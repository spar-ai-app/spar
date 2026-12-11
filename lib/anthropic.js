'use strict';
const { randomUUID } = require('crypto');
const { SYSTEM } = require('./openrouter');
const budget = require('./anthropic-budget');
const keys = require('./api-keys');
const { legacyPresent, validSecret } = require('./api-key-store');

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
const defaultFetch = (...args) => globalThis.fetch(...args);

function endpoint(keyReader) {
  const base = process.env.SPAR_TEST_ANTHROPIC_BASE_URL;
  if (base === undefined) return 'https://api.anthropic.com/v1/messages';
  if (keyReader === undefined) throw new Error('Claude API test endpoint requires an injected key reader.');
  if (!/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?\/?$/.test(base)) {
    throw new Error('Claude API test endpoint must use HTTP on localhost or 127.0.0.1.');
  }
  return base.replace(/\/$/, '') + '/v1/messages';
}

function rate(model, tokens) {
  const { prices, tier } = catalog[model];
  return prices[tier && tokens > tier ? 1 : 0];
}

function usageCost(model, usage) {
  const { input_tokens: input, output_tokens: output } = usage;
  const reads = usage.cache_read_input_tokens ?? 0;
  const writes = usage.cache_creation_input_tokens ?? 0;
  const searches = usage.server_tool_use?.web_search_requests ?? 0;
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
function reservationFor(model, input, web) {
  const { prices, maxTokens } = catalog[model];
  const top = prices.at(-1);
  if (!web) {
    const price = rate(model, input);
    return input * price.input + maxTokens * price.output;
  }
  const uses = webSearch.max_uses;
  return (uses + 1) * input * top.input + (uses * (uses + 1) / 2) * searchInput * top.input +
    maxTokens * top.output + uses * searchFee;
}

function requestBody(model, { system, messages, effort, web }) {
  const { maxTokens, thinking } = catalog[model];
  return { model, system, messages, stream: true, max_tokens: maxTokens,
    ...(thinking && { thinking: { type: 'adaptive' } }),
    output_config: { effort },
    ...(web === true && { tools: [{ ...webSearch }] }) };
}

async function withRequestTimeout(signal, run) {
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  const total = setTimeout(() => controller.abort(new Error('Claude API request timed out.')), budget.requestTimeout);
  let idle;
  const onData = () => {
    clearTimeout(idle);
    idle = setTimeout(() => controller.abort(new Error('Claude API stopped sending data.')), 120_000);
    idle.unref();
  };
  total.unref();
  if (signal?.aborted) abort();
  signal?.addEventListener('abort', abort, { once: true });
  onData();
  try { return await run(controller.signal, onData); }
  finally {
    clearTimeout(total);
    clearTimeout(idle);
    signal?.removeEventListener('abort', abort);
  }
}

// Cited web pages as a Sources list under the reply. Only http and https URLs are kept.
function sourceList(citations) {
  if (!citations.size) return '';
  const lines = [...citations].map(([url, title]) => `- ${title ? title.replace(/\s+/g, ' ').trim() + ': ' : ''}${url}`);
  return '\n\nSources:\n' + lines.join('\n');
}

// Builds the reply from text blocks and deltas. Thinking counts toward estimated usage. Text that
// resumes after another block starts on a new line. Cited URLs are listed after the text.
async function readReply(response, model, settle, onOutput, allowEmpty = false) {
  let text = '', buffer = '', usage = {}, started = false, complete = false, finalUsage = false, stopReason = null;
  let afterOther = false, outputBytes = 0;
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
      if (block?.type === 'thinking' && typeof block.thinking === 'string') outputBytes += Buffer.byteLength(block.thinking);
      if (block?.type !== 'text') afterOther = true;
      else if (afterOther) {
        if (text && !text.endsWith('\n')) text += '\n';
        afterOther = false;
      }
      if (block?.type === 'text' && typeof block.text === 'string') {
        text += block.text;
        outputBytes += Buffer.byteLength(block.text);
      }
    }
    if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta' &&
        typeof event.delta.text === 'string') {
      text += event.delta.text;
      outputBytes += Buffer.byteLength(event.delta.text);
    }
    if (event.type === 'content_block_delta' && event.delta?.type === 'thinking_delta' &&
        typeof event.delta.thinking === 'string') outputBytes += Buffer.byteLength(event.delta.thinking);
    if (event.type === 'content_block_delta' && event.delta?.type === 'citations_delta') {
      const { url, title } = event.delta.citation || {};
      if (typeof url === 'string' && /^https?:\/\/[^\s]+$/i.test(url) && !citations.has(url)) {
        citations.set(url, typeof title === 'string' ? title : '');
      }
    }
    if (event.type === 'message_delta') {
      if (typeof event.delta?.stop_reason === 'string') stopReason = event.delta.stop_reason;
      if (event.usage) {
        for (const [key, value] of Object.entries(event.usage)) {
          if (value != null) usage[key] = value;
        }
        finalUsage ||= started && Number.isSafeInteger(event.usage.output_tokens) && event.usage.output_tokens >= 0;
      }
    }
    if (event.type === 'message_stop') complete = true;
  }
  try {
    for await (const chunk of response.body) {
      onOutput?.();
      buffer += decoder.decode(chunk, { stream: true });
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        read(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
      }
    }
    read(buffer + decoder.decode());
    if (!complete || !finalUsage || !usageCost(model, usage) || (!allowEmpty && !text.trim())) {
      throw new Error('incomplete reply');
    }
    // Citations are returned separately so the conversation history holds only what the model wrote
    // and continuations merge into one deduplicated Sources list.
    return { text, citations: [...citations], stopReason };
  } catch {
    throw Object.assign(new Error('incomplete reply'), { stopReason, partial: { text, citations: [...citations] } });
  } finally {
    const actual = started && (finalUsage ? usageCost(model, usage) : outputBytes > 0 && usageCost(model, {
      ...usage, output_tokens: Math.max(usage.output_tokens ?? 0, Math.ceil(outputBytes / 4))
    }));
    if (actual) settle(actual);
  }
}

// A stop reason from the API, safe to show in a message.
const stopReasons = new Set(['end_turn', 'stop_sequence', 'max_tokens', 'pause_turn', 'refusal',
  'model_context_window_exceeded', 'tool_use']);
const reasonName = reason => stopReasons.has(reason) ? reason : 'unknown';

function makePlayer(model, { keyReader, fetch = defaultFetch, alias, key } = {}) {
  if (!Object.hasOwn(catalog, model)) throw new Error(`Unknown Claude API model. Allowed models: ${models.join(', ')}.`);
  if (fetch !== defaultFetch && keyReader === undefined) throw new Error('An injected Claude API fetch requires an injected key reader.');
  const { name } = catalog[model];
  const conversations = new Map();
  const managed = keyReader === undefined;
  let selected = key ?? undefined, paths;
  const withActiveKey = action => keys.withActive('anthropic', selected.id, action);
  return {
    id: 'anthropic', model, name, color: 'purple', api: true, spent: 0,
    get budgetKey() { return selected; },
    budgetStatus() {
      if (managed && !paths) return null;
      const state = budget.status({ doctor: true, paths });
      return selected && selected.ledgerDir !== 'legacy'
        ? state.replace('Claude API budget:', `Claude API budget (${selected.alias}):`)
        : state;
    },
    async play({ prompt, resume, onStep, onText, onMode, code, web, effort, provenance, signal, onOutput }) {
      if (code) throw new Error(codeRefusal);
      const level = effort ?? catalog[model].effort;
      if (!efforts.includes(level)) throw new Error(`Claude API effort must be one of ${efforts.join(', ')}.`);
      const url = endpoint(keyReader);
      const session = resume && conversations.has(resume) ? resume : randomUUID();
      const messages = [...(conversations.get(session) || []), { role: 'user', content: prompt }];
      let text = '', total = 0, stopReason;
      const citations = new Map();
      const request = async () => {
        const input = Buffer.byteLength(SYSTEM, 'utf8') +
          messages.reduce((sum, msg) => sum + Buffer.byteLength(msg.content, 'utf8') + 16, 64);
        const body = JSON.stringify(requestBody(model, { system: SYSTEM, messages, effort: level, web }));
        const reservation = reservationFor(model, input, web === true);
        if (managed && !paths) {
          selected ??= keys.resolve('anthropic', alias);
          paths = keys.ledger('anthropic', selected);
        }
        let charged = 0;
        return budget.charge(model, reservation, () => {
          let key;
          try {
            key = (managed ? keys.read('anthropic', selected.id) : keyReader()).trim();
            if (!validSecret(key)) throw new Error('invalid key');
          } catch {
            throw Object.assign(new Error(managed
              ? 'Claude API key unavailable. Run spar players keys list anthropic and check your key storage.'
              : 'Claude API key unavailable. Check the spar-anthropic-api Keychain item or ~/.spar/anthropic-api-key (0600).'),
              { budgetUnavailable: true });
          }
          onMode?.('think');
          onStep?.('thinking');
          return (until, settle) => withRequestTimeout(signal, async (requestSignal, onData) => {
            try {
              requestSignal.throwIfAborted();
              budget.checkRequestWindow(until);
            } catch (error) {
              settle({ cost: 0, unsent: true });
              throw error;
            }
            charged = reservation;
            let response;
            try {
              // The key goes only into this header, on a request to endpoint().
              response = await fetch(url, {
                method: 'POST', redirect: 'error', signal: requestSignal,
                headers: { 'x-api-key': key, 'anthropic-version': '2026-10-21', 'content-type': 'application/json' },
                body,
              });
            } catch { throw new Error('Claude API request failed.'); }
            onData();
            onOutput?.();
            if (!response.ok) {
              // Anthropic bills nothing for a refused request (429, 529 and the like), so the reservation is returned.
              charged = 0;
              settle({ cost: 0 });
              // An exhausted credit balance comes back as HTTP 400 with a billing message.
              const detail = response.status === 400 ? await response.text().catch(() => '') : '';
              if (!detail) await response.body?.cancel().catch(() => {});
              throw Object.assign(new Error(`Claude API request failed (HTTP ${response.status}).`),
                { budgetUnavailable: response.status === 401 || response.status === 403 || /credit balance/i.test(detail) });
            }
            // Remove the credential even if it spans stream chunks or continuation passes.
            const redact = value => value.split(key).join('[redacted]');
            let reply;
            let failed = false;
            try {
              reply = await readReply(response, model, actual => {
                charged = actual.cost;
                settle(actual);
              }, () => { onData(); onOutput?.(); }, stopReason === 'max_tokens');
            } catch (error) {
              await response.body?.cancel().catch(() => {});
              const reason = error?.stopReason ? ` (stop reason: ${reasonName(error.stopReason === key ? null : error.stopReason)})` : '';
              if (signal?.aborted || !error.partial || (!text.trim() && !error.partial.text.trim())) {
                throw new Error(`Claude API stopped before returning a complete reply${reason}.`);
              }
              reply = error.partial;
              failed = true;
            }
            signal?.throwIfAborted();
            return { text: redact(reply.text), combined: redact(text + reply.text),
              citations: reply.citations.map(([citedUrl, title]) => [redact(citedUrl), redact(title)]),
              stopReason: reasonName(reply.stopReason === key ? null : reply.stopReason), failed };
          });
        }, paths, managed ? withActiveKey : undefined).catch(error => {
          const failure = managed && error?.code && !error.budgetUnavailable
            ? new Error('Claude API budget storage is unavailable. ' + paths.command)
            : error;
          if (failure instanceof Error) failure.cost = (total + charged) / budget.scale;
          throw failure;
        }).finally(() => {
          total += charged;
          this.spent += charged / budget.scale;
        });
      };
      const originalLength = messages.length;
      let couldNotFinish = false;
      do {
        let result;
        try {
          result = await request();
        } catch (error) {
          if (stopReason !== 'max_tokens' || signal?.aborted) throw error;
          couldNotFinish = true;
          break;
        }
        text = result.combined;
        for (const [citedUrl, title] of result.citations) {
          if (!citations.has(citedUrl)) citations.set(citedUrl, title);
        }
        stopReason = result.stopReason;
        if (result.failed || (stopReason === 'max_tokens' && !result.text.trim())) {
          couldNotFinish = true;
          break;
        }
        if (stopReason === 'max_tokens') {
          messages.push({ role: 'assistant', content: result.text });
          messages.push({ role: 'user', content: 'Continue your reply exactly where you stopped. Do not repeat any previous text.' });
        }
      } while (stopReason === 'max_tokens');
      const warnings = [];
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
        ...(warnings.length && { warnings }) };
    },
  };
}

function hasKey(keyReader, key) {
  try {
    if (keyReader !== undefined) return validSecret(keyReader()?.trim());
    const selected = key === undefined ? keys.resolveConfigured('anthropic') : key;
    return selected ? validSecret(keys.read('anthropic', selected.id).trim()) : legacyPresent();
  } catch { return false; }
}

module.exports = { catalog, codeRefusal, efforts, isAnthropic, makePlayer, models, hasKey, usageCost, reservationFor, requestBody,
  searchFee, searchInput };
