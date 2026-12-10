'use strict';
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { randomUUID } = require('crypto');
const { SYSTEM } = require('./openrouter');
const budget = require('./anthropic-budget');

// Prices in nanodollars per token (dollars per million tokens x 1000), from Anthropic's model docs.
// Each tier lists input, output, cache read and 5-minute cache write. Only Haiku has a second tier,
// used when the prompt (input plus cache reads and writes) is over `tier` tokens.
const rates = (input, output, cacheRead, cacheWrite) => Object.freeze({ input, output, cacheRead, cacheWrite });
// `thinking` means spar sends thinking: { type: 'adaptive' }. Fable always thinks and must not be sent a
// thinking parameter, so it is false there; its thinking still counts as output and fits in maxTokens.
const catalog = Object.freeze({
  'claude-fable-5-2': Object.freeze({ name: 'Claude Fable 5.2', prices: Object.freeze([rates(8000, 40000, 200, 10000)]),
    maxTokens: 16000, thinking: false, effort: 'medium' }),
  'claude-opus-5-5': Object.freeze({ name: 'Claude Opus 5.5', prices: Object.freeze([rates(4000, 20000, 400, 5000)]),
    maxTokens: 16000, thinking: true, effort: 'medium' }),
  'claude-sonnet-5-5': Object.freeze({ name: 'Claude Sonnet 5.5', prices: Object.freeze([rates(2000, 10000, 100, 2500)]),
    maxTokens: 16000, thinking: true, effort: 'medium' }),
  'claude-haiku-5-5': Object.freeze({ name: 'Claude Haiku 5.5', prices: Object.freeze([rates(100, 500, 10, 125), rates(500, 2500, 50, 625)]),
    tier: 100000, maxTokens: 8000, thinking: false, effort: 'low' }),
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

function readKey() {
  if (process.platform === 'darwin') {
    const result = spawnSync('/usr/bin/security', ['find-generic-password', '-s', 'spar-anthropic-api', '-w'],
      { shell: false, env: {}, encoding: 'utf8', timeout: 5000 });
    if (result.status !== 0) throw new Error('Keychain lookup failed.');
    return result.stdout;
  }
  return budget.readPrivate(path.join(os.homedir(), '.spar', 'anthropic-api-key'));
}

function endpoint(keyReader) {
  const base = process.env.SPAR_TEST_ANTHROPIC_BASE_URL;
  if (base === undefined) return 'https://api.anthropic.com/v1/messages';
  if (keyReader === readKey) throw new Error('Claude API test endpoint requires an injected key reader.');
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
  const timeout = AbortSignal.timeout(budget.requestTimeout);
  if (!signal) return run(timeout);
  if (AbortSignal.any) return run(AbortSignal.any([signal, timeout]));
  // Node versions before 18.17 do not have AbortSignal.any.
  const controller = new AbortController();
  const abort = event => controller.abort(event.target.reason);
  if (signal.aborted) controller.abort(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  timeout.addEventListener('abort', abort, { once: true });
  try { return await run(controller.signal); }
  finally {
    signal.removeEventListener('abort', abort);
    timeout.removeEventListener('abort', abort);
  }
}

const maxSources = 20;

// Cited web pages as a Sources list under the reply. Only http and https URLs are kept.
function sourceList(citations) {
  if (!citations.size) return '';
  const lines = [...citations].map(([url, title]) => `- ${title ? title.replace(/\s+/g, ' ').trim() + ': ' : ''}${url}`);
  return '\n\nSources:\n' + lines.join('\n');
}

// Builds the reply from text deltas. Thinking, signatures, server tool calls and search results arrive as
// other event and delta types and are skipped. Text that resumes after a non-text block (a search, for
// example) starts on a new line. Cited URLs are listed after the text.
async function readReply(response, model, settle, onOutput) {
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
      if (event.content_block?.type !== 'text') afterOther = true;
      else if (afterOther) {
        if (text && !text.endsWith('\n')) text += '\n';
        afterOther = false;
      }
    }
    if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta' &&
        typeof event.delta.text === 'string') text += event.delta.text;
    if (event.type === 'content_block_delta' && event.delta?.type === 'citations_delta') {
      const { url, title } = event.delta.citation || {};
      if (typeof url === 'string' && /^https?:\/\/[^\s]+$/i.test(url) && url.length <= 2000 &&
          !citations.has(url) && citations.size < maxSources) {
        citations.set(url, typeof title === 'string' ? title.slice(0, 200) : '');
      }
    }
    if (event.type === 'message_delta') {
      if (typeof event.delta?.stop_reason === 'string') stopReason = event.delta.stop_reason;
      if (event.usage) {
        for (const [key, value] of Object.entries(event.usage)) {
          if (value != null) usage[key] = value;
        }
        finalUsage = started && event.usage.output_tokens != null;
        const actual = finalUsage && usageCost(model, usage);
        if (actual) settle(actual);
      }
    }
    if (event.type === 'message_stop') complete = true;
  }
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
  if (!complete || !finalUsage || !usageCost(model, usage) || !text.trim()) {
    throw Object.assign(new Error('incomplete reply'), { stopReason });
  }
  // The Sources list is kept apart so the conversation history holds only what the model wrote.
  return { text, sources: sourceList(citations), stopReason };
}

// A stop reason from the API, safe to show in a message.
const reasonName = reason => typeof reason === 'string' && /^[a-z_]{1,40}$/.test(reason) ? reason : 'unknown';

function makePlayer(model, { keyReader = readKey, fetch = defaultFetch } = {}) {
  if (!Object.hasOwn(catalog, model)) throw new Error(`Unknown Claude API model. Allowed models: ${models.join(', ')}.`);
  if (fetch !== defaultFetch && keyReader === readKey) throw new Error('An injected Claude API fetch requires an injected key reader.');
  const { name, maxTokens } = catalog[model];
  const conversations = new Map();
  return {
    id: 'anthropic', model, name, color: 'purple', api: true, spent: 0,
    async play({ prompt, resume, onStep, onText, onMode, code, web, effort, provenance, signal, onOutput }) {
      if (code) throw new Error(codeRefusal);
      const level = effort ?? catalog[model].effort;
      if (!efforts.includes(level)) throw new Error(`Claude API effort must be one of ${efforts.join(', ')}.`);
      const url = endpoint(keyReader);
      const session = resume && conversations.has(resume) ? resume : randomUUID();
      const messages = [...(conversations.get(session) || []), { role: 'user', content: prompt }];
      const input = Buffer.byteLength(SYSTEM, 'utf8') +
        messages.reduce((sum, msg) => sum + Buffer.byteLength(msg.content, 'utf8') + 16, 64);
      const body = JSON.stringify(requestBody(model, { system: SYSTEM, messages, effort: level, web }));
      const reservation = reservationFor(model, input, web === true);
      let charged = 0, stopReason = null;
      const result = await budget.charge(model, reservation, () => {
        let key;
        try {
          key = keyReader().trim();
          if (!/^[!-~]+$/.test(key)) throw new Error('invalid key');
        } catch {
          throw Object.assign(new Error('Claude API key unavailable. Check the spar-anthropic-api Keychain item or ~/.spar/anthropic-api-key (0600).'),
            { budgetUnavailable: true });
        }
        onMode?.('think');
        onStep?.('thinking');
        return (until, settle) => withRequestTimeout(signal, async requestSignal => {
          try { budget.checkRequestWindow(until); }
          catch (error) {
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
          let reply;
          try {
            reply = await readReply(response, model, actual => {
              charged = actual.cost;
              settle(actual);
            }, onOutput);
          } catch (error) {
            await response.body?.cancel().catch(() => {});
            const reason = error?.stopReason ? ` (stop reason: ${reasonName(error.stopReason)})` : '';
            throw new Error(`Claude API stopped before returning a complete reply${reason}.`);
          }
          stopReason = reply.stopReason;
          // Buffer until the credential can be removed even if it spans stream chunks.
          const redact = value => value.split(key).join('[redacted]');
          return { text: redact(reply.text), sources: redact(reply.sources) };
        });
      }).catch(error => {
        // The cost this failed attempt left in the budget: the full reservation for an abort or a broken
        // stream, nothing for a refused request or one never sent.
        if (error instanceof Error) error.cost = charged / budget.scale;
        throw error;
      }).finally(() => { this.spent += charged / budget.scale; });
      const warnings = [];
      if (stopReason === 'max_tokens') {
        warnings.push(`${name} reached its ${maxTokens}-token output limit, so its reply may be cut short.`);
      } else if (stopReason === 'pause_turn') {
        warnings.push(`${name} paused before finishing its turn, so its reply may be incomplete.`);
      } else if (stopReason === 'refusal') {
        warnings.push(`${name} declined to continue (stop reason: refusal), so its reply may be incomplete.`);
      } else if (stopReason !== 'end_turn' && stopReason !== 'stop_sequence') {
        warnings.push(`${name} stopped for an unexpected reason (stop reason: ${reasonName(stopReason)}), so its reply may be incomplete.`);
      }
      // The history keeps the reply without its Sources list, so the next turn does not send the list
      // back as if the model wrote it. The caller gets the reply with the list.
      messages.push({ role: 'assistant', content: result.text });
      conversations.set(session, messages);
      const reply = result.text + result.sources;
      if (provenance) provenance.system_prompt = SYSTEM;
      onText?.(reply);
      return { text: reply.trim(), rawText: reply, session, cost: charged / budget.scale,
        ...(warnings.length && { warnings }) };
    },
  };
}

// Whether a Claude API key is set up where makePlayer reads it (the Keychain on macOS, else ~/.spar/anthropic-api-key).
function hasKey(keyReader = readKey) {
  try { const key = keyReader(); return typeof key === 'string' && /^[!-~]+$/.test(key.trim()); } catch { return false; }
}

module.exports = { catalog, codeRefusal, efforts, isAnthropic, makePlayer, models, hasKey, usageCost, reservationFor, requestBody,
  searchFee, searchInput };
