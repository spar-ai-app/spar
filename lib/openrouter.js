'use strict';
// Any model on OpenRouter as a player, with your own key (OPENROUTER_API_KEY).
// You pay OpenRouter directly; spar never sees the bill. Each side keeps its own conversation in memory.
const { createHash } = require('node:crypto');
const { minimumOutput } = require('./anthropic-budget');
const officialBase = 'https://openrouter.ai/api/v1';
const BASE = () => process.env.OPENROUTER_BASE_URL || officialBase;

function checkedURL(address, relativeTo) {
  const invalid = new Error('OPENROUTER_BASE_URL must use https without a username or password.');
  let url;
  try { url = new URL(address, relativeTo); } catch { throw invalid; }
  if (typeof relativeTo === 'string' && relativeTo !== '') {
    let baseProtocol;
    try { baseProtocol = new URL(relativeTo).protocol; } catch { throw invalid; }
    if (baseProtocol === 'https:' && url.protocol === 'http:') throw invalid;
  }
  const local = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || (url.protocol !== 'https:' && !local)) throw invalid;
  return url.href;
}

function endpoint(base, path) {
  const href = checkedURL(base);
  if (/[?#]/.test(href)) throw new Error('OPENROUTER_BASE_URL must not contain a query or fragment.');
  return href.replace(/\/$/, '') + path;
}

const conversations = new Map(); // session id -> messages
let nextId = 1;

const SYSTEM = 'You are a helpful AI assistant chatting with the user. Answer naturally and use Markdown where it helps. If the request is ambiguous and the answer depends on details only the user knows, ask them first. The user is also asking another AI and will share its replies: judge them on their merits.';

function prettyName(model) {
  const tail = String(model).split('/').pop().replace(/:.*$/, '');
  return tail.split(/[-_]/).map(w => (/^\d/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1))).join(' ')
    .replace(/\bGpt\b/g, 'GPT').replace(/\bAi\b/g, 'AI').replace(/\bLlama\b/g, 'Llama');
}

const pricing = new Map();
const PRICE_AGE_MS = 10 * 60000; // a long match must notice a price rise
async function prices(base = BASE()) {
  let url = endpoint(base, '/models');
  const saved = pricing.get(base);
  if (saved && Math.abs(Date.now() - saved.at) < PRICE_AGE_MS) return saved.catalog;
  // A failed refresh keeps the last known prices: the key's own credit limit still holds.
  const none = () => saved?.catalog ?? new Map();
  try {
    const options = { redirect: 'manual', signal: AbortSignal.timeout(5000) };
    let r = await fetch(url, options);
    for (let hops = 0; [301, 302, 303, 307, 308].includes(r.status); hops++) {
      await r.body?.cancel();
      const location = r.headers.get('location');
      if (!location || hops >= 5) return none();
      url = checkedURL(location, url);
      r = await fetch(url, options);
    }
    if (!r.ok) return none();
    const { data } = await r.json();
    const catalog = new Map(data.filter(m => typeof m?.id === 'string' && m.id).map(m => [m.id, m]));
    if (![...catalog.values()].some(m => nonnegative(m.pricing?.prompt) && nonnegative(m.pricing?.completion))) return none(); // not a price list
    pricing.set(base, { catalog, at: Date.now() });
    return catalog;
  } catch { return none(); }
}

const nonnegative = value => (typeof value === 'number' || (typeof value === 'string' && value.trim()))
  && Number.isFinite(Number(value)) && Number(value) >= 0;

const limitNotice = (tokens, source, rest = false) => `${rest ? 'The rest of this answer' : 'This answer'} was limited to ${tokens.toLocaleString('en-US')} tokens by what is left of ${source}.`;

// Dollars as a whole number of 1e-18 dollars, read from the decimal digits as published, so no float error
// can cost a token or hide a cost. More digits are rounded up, or down for the credit that is left.
function exact(value, roundUp = true) {
  // Every number that JavaScript prints matches, and so does every decimal text up to these lengths.
  const [, whole, part = '', power = '0'] = /^\+?(\d{0,400})(?:\.(\d{0,400}))?(?:e([+-]?\d{1,3}))?$/i.exec(String(value).trim()) ?? [];
  if (whole === undefined) throw new Error('OpenRouter sent a price that spar cannot read.');
  const shift = 18 + Number(power) - part.length;
  const digits = BigInt(whole + part);
  if (shift >= 0) return digits * 10n ** BigInt(shift);
  const cut = 10n ** BigInt(-shift);
  return (digits + (roundUp ? cut - 1n : 0n)) / cut;
}

// The largest output allowance that `left` dollars pay for: all of it when it fits, null below the floor.
function fitOutput({ rates, input, web, maxOutput }, left) {
  // The price of a search counts only when this turn can search.
  const search = web ? [exact(0.004), exact(rates.web_search ?? 0)].reduce((a, b) => a > b ? a : b) : 0n;
  const fixed = BigInt(input) * exact(rates.prompt) + exact(rates.request ?? 0) + 3n * search;
  const rate = exact(rates.completion), room = exact(left, false) - fixed;
  if (room >= rate * BigInt(maxOutput)) return maxOutput;
  if (room <= 0n) return null;
  const tokens = Number(room / rate);
  return tokens >= minimumOutput ? tokens : null;
}

// What a turn can cost, with what fitOutput needs to shorten it (`price`).
async function priceTurn(model, { messages, web = false, base = BASE() } = {}) {
  const entry = (await prices(base)).get(model);
  const rates = entry?.pricing;
  const context = entry?.context_length;
  const listedOutput = entry?.top_provider?.max_completion_tokens;
  const maxOutput = Number.isSafeInteger(listedOutput) && listedOutput > 0 ? listedOutput : context;
  if (!nonnegative(rates?.prompt) || !nonnegative(rates?.completion) ||
      !Number.isSafeInteger(maxOutput) || maxOutput <= 0) return null;
  const perRequest = rates.request ?? 0;
  // Default plugin pricing is $4 per 1,000 results. Search text can fill the model context.
  const perSearch = web ? rates.web_search ?? 0 : 0;
  if (web && (!Number.isSafeInteger(context) || context <= 0)) return null;
  if (!nonnegative(perRequest) || !nonnegative(perSearch)) return null;
  const input = messages ? Buffer.byteLength(JSON.stringify(messages), 'utf8') : 4000;
  const searchFee = web ? 3 * Math.max(0.004, Number(perSearch)) : 0;
  const fees = Number(perRequest) + searchFee;
  const likely = input * Number(rates.prompt) + fees + Number(rates.completion) * Math.min(1500, maxOutput);
  const fullInput = web ? Math.max(input, context) : input;
  const costWith = output => fullInput * Number(rates.prompt) + fees + Number(rates.completion) * output;
  const maximum = costWith(maxOutput);
  return Number.isFinite(maximum) ? { likely, maximum, maxOutput, costWith, price: { rates, input: fullInput, web, maxOutput } } : null;
}

async function estimateTurn(model, options) {
  const { likely, maximum, maxOutput } = await priceTurn(model, options) ?? {};
  return maxOutput ? { likely, maximum, maxOutput } : null;
}

const dollars = value => '$' + (value > 0 && value < 0.0001 ? value.toPrecision(2) : value.toFixed(value < 0.01 ? 4 : 2));

async function knownModel(model) { const p = await prices(); return !p.size || p.has(model); }

async function keyInfo(url, key, signal, problem) {
  const response = await fetch(url, { headers: { authorization: 'Bearer ' + key },
    redirect: 'error', signal: signal ?? AbortSignal.timeout(5000) });
  if (!response.ok && problem) {
    if (response.status === 401) problem.keyProblem = true;
    if ([402, 429].includes(response.status)) problem.usageLimit = true;
  }
  return response.ok ? (await response.json()).data : undefined;
}

const hasLimit = data => Number.isFinite(data?.limit) && data.limit > 0;
const hasCredit = data => Number.isFinite(data.limit_remaining) && data.limit_remaining > 0;
const validCap = cap => Number.isFinite(cap) && cap > 0;

const connectorKeyId = (key = process.env.SPAR_CONNECTOR_OPENROUTER_API_KEY) =>
  key ? createHash('sha256').update(key).digest('hex') : null;

async function checkConnectorKey(cap, signal, expectedId, problem = {}) {
  const key = process.env.SPAR_CONNECTOR_OPENROUTER_API_KEY;
  if (expectedId !== undefined && connectorKeyId(key) !== expectedId) return false;
  if (!key) problem.keyProblem = true;
  if (!key || !validCap(cap)) return false;
  const data = await keyInfo(endpoint(officialBase, '/key'), key, signal, problem);
  if (hasLimit(data) && data.limit_remaining === 0) problem.usageLimit = true;
  return connectorLimit(data, cap);
}

function connectorLimit(data, cap) {
  return validCap(cap) && data?.is_management_key === false && data.include_byok_in_limit === true && data.limit_reset === null &&
    hasLimit(data) && data.limit <= cap && hasCredit(data);
}

const signingKey = connectorRoute => connectorRoute ? process.env.SPAR_CONNECTOR_OPENROUTER_API_KEY : process.env.OPENROUTER_API_KEY;

function preflight(model, options = {}) {
  return checkTurn(model, options, signingKey(options.connectorRoute));
}

async function checkTurn(model, { messages, web, connectorRoute, connectorCap, signal }, key) {
  const base = connectorRoute ? officialBase : BASE();
  if (!key) throw new Error('No OpenRouter key. Get one at https://openrouter.ai/settings/keys before playing.');
  const checkSignal = signal && AbortSignal.any ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : signal;
  const problem = {};
  const data = await keyInfo(endpoint(base, '/key'), key, checkSignal, problem).catch(() => undefined);
  signal?.throwIfAborted();
  if (!data) throw Object.assign(new Error('Could not verify your OpenRouter key limit. Check your key and try again.'), problem);
  if (!hasLimit(data)) throw new Error('Set a credit limit on your OpenRouter key at https://openrouter.ai/settings/keys before playing.');
  if (connectorRoute && !connectorLimit(data, connectorCap)) {
    throw new Error('Verify your OpenRouter connector key limit at https://openrouter.ai/settings/keys before playing.');
  }
  const reportsByok = data.is_byok === true || data.byok_usage > 0 || data.byok_usage_daily > 0 ||
    data.byok_usage_weekly > 0 || data.byok_usage_monthly > 0;
  if (data.include_byok_in_limit === false || (reportsByok && data.include_byok_in_limit !== true)) {
    throw new Error('Include BYOK usage in your OpenRouter key limit at https://openrouter.ai/settings/keys before playing.');
  }
  if (!hasCredit(data)) throw Object.assign(new Error('Your OpenRouter key has no remaining credit.'), { usageLimit: true });
  const estimate = await priceTurn(model, { messages, web: web && !connectorRoute, base });
  if (!estimate) throw new Error(`Could not estimate the maximum turn cost for OpenRouter model ${model}.`);
  const maxOutput = fitOutput(estimate.price, data.limit_remaining);
  if (!maxOutput) {
    const least = estimate.costWith(Math.min(minimumOutput, estimate.maxOutput));
    throw Object.assign(new Error(`Your OpenRouter key has ${dollars(data.limit_remaining)} left. The next turn could cost ${dollars(least)} even with a short answer.`),
      { usageLimit: true });
  }
  if (maxOutput === estimate.maxOutput) return { likely: estimate.likely, maximum: estimate.maximum, maxOutput };
  // Only the answer gets shorter. The key's own limit stays enforced by OpenRouter.
  const maximum = estimate.costWith(maxOutput);
  return { likely: Math.min(estimate.likely, maximum), maximum, maxOutput, limited: true };
}

function makePlayer(model) {
  return {
    id: 'openrouter', model, name: prettyName(model), color: 'purple', api: true, spent: 0,
    install: 'get a key at https://openrouter.ai/settings/keys, then set OPENROUTER_API_KEY', login: 'OPENROUTER_API_KEY',
    async play({ prompt, web, onStep, onText, onMode, resume, provenance, connectorRoute, connectorCap, connectorKey, signal, onOutput, solo }) {
      const key = signingKey(connectorRoute);
      if (connectorRoute && connectorKey !== undefined && connectorKeyId(key) !== connectorKey) {
        throw new Error('The OpenRouter connector key changed. Create a new plan.');
      }
      if (!key) throw Object.assign(new Error('No OpenRouter key. Get one at https://openrouter.ai/settings/keys and set OPENROUTER_API_KEY.'), { noKey: true });
      const session = resume && conversations.has(resume) ? resume : `or-${nextId++}`;
      const messages = [...(conversations.get(session) || [{ role: 'system', content: SYSTEM }])];
      if (provenance) provenance.system_prompt = SYSTEM;
      messages.push({ role: 'user', content: prompt });
      const base = connectorRoute ? officialBase : BASE();
      const { maxOutput, limited } = await checkTurn(model, { messages, web, connectorRoute, connectorCap, signal }, key);
      const body = { model, messages, max_tokens: maxOutput, stream: true, usage: { include: true } };
      if (connectorRoute) {
        body.provider = { only: [connectorRoute], allow_fallbacks: false };
      }
      // Connector turns never get the web plugin, whatever the caller passed.
      if (web && !connectorRoute) body.plugins = [{ id: 'web', max_results: 3 }];
      if (web && !connectorRoute) onMode?.('tool', { dir: 'in' });
      else onMode?.('think');
      if (onStep) onStep(web && !connectorRoute ? 'searching the web' : 'thinking');
      require('./stop').check();
      const sent = !signal?.aborted;
      let r;
      try {
        r = await fetch(endpoint(base, '/chat/completions'), {
          method: 'POST',
          redirect: 'error',
          ...(signal && { signal }),
          headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'HTTP-Referer': 'https://github.com/spar-ai-app/spar', 'X-Title': 'spar' },
          body: JSON.stringify(body),
        });
      } catch (error) {
        if (sent && signal?.aborted) this.unpriced = (this.unpriced || 0) + 1;
        throw error;
      }
      onOutput?.();
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        const msg = (j.error && j.error.message) || r.statusText;
        if (r.status === 401) throw Object.assign(new Error(`OpenRouter didn't accept your key (OPENROUTER_API_KEY). ${msg}`), { keyProblem: true });
        if (r.status === 402) {
          throw Object.assign(new Error(`Your OpenRouter account is out of credits. Top up at https://openrouter.ai/settings/credits. ${msg}`), { usageLimit: true });
        }
        throw Object.assign(new Error(`OpenRouter (${model}) stopped with an error ${r.status}: ${msg}`), { usageLimit: r.status === 429 });
      }
      let text = '', buf = '', cost = null, finishReason = null;
      const dec = new TextDecoder();
      const read = line => {
        line = line.trim();
        if (!line.startsWith('data:')) return;
        const data = line.slice(5).trim();
        if (data === '[DONE]') return;
        let e; try { e = JSON.parse(data); } catch { return; }
        if (!e || typeof e !== 'object') return;
        const choice = e.choices && e.choices[0];
        if (e.usage && nonnegative(e.usage.cost)) cost = Number(e.usage.cost);
        // A failure after the reply has started arrives inside the stream, as an error, as a finish
        // reason, or both. The text before it is not the answer.
        const failed = e.error || (choice && choice.finish_reason === 'error' && (choice.error || {}));
        // 402 and 429 are a limit here too, as when the request itself is refused.
        if (failed) throw Object.assign(new Error(`OpenRouter (${model}) stopped with an error partway through its reply: ${typeof failed === 'string' ? failed : failed.message || failed.code || 'no reason given'}`),
          [402, 429].includes(Number(failed.code)) && { usageLimit: true });
        if (choice?.finish_reason) finishReason = choice.finish_reason;
        const d = choice && choice.delta;
        if (d && d.content) { text += d.content; if (onText) onText(text); }
        if (provenance) {
          if (typeof e.model === 'string') provenance.model = e.model;
          if (typeof e.id === 'string') provenance.completion_id = e.id;
          if (e.usage) provenance.usage = nonnegative(e.usage.cost) ? e.usage : { ...e.usage, cost: undefined };
          if (text) provenance.reply = text;
        }
      };
      try {
        for await (const chunk of r.body) {
          onOutput?.();
          buf += dec.decode(chunk, { stream: true });
          let i;
          while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); read(line); }
        }
        // The last line can arrive without a line break.
        read(buf + dec.decode());
      } catch (error) {
        if (cost === null) this.unpriced = (this.unpriced || 0) + 1; else this.spent += cost;
        await r.body?.cancel().catch(() => {});
        if (signal?.aborted) {
          throw Object.assign(new Error(`OpenRouter (${model}) was stopped before it finished.`),
            { cause: error, ...(text.trim() && { partialText: text.trim() }), ...(error.usageLimit && { usageLimit: true }) });
        }
        // Alone, the text from before the stream broke is kept.
        if (solo && text.trim()) error.partialText = text.trim();
        throw error;
      }
      if (cost === null) this.unpriced = (this.unpriced || 0) + 1; else this.spent += cost;
      const warnings = limited ? [limitNotice(maxOutput, 'your OpenRouter key limit')] : [];
      if (!text.trim()) throw new Error([`OpenRouter (${model}) sent back an empty reply.`, ...warnings].join(' '));
      if (finishReason === 'content_filter') warnings.push(`OpenRouter (${model}) filtered its reply.`);
      if (finishReason === 'length') warnings.push(`OpenRouter (${model}) reached its output limit, so its reply may be incomplete.`);
      if (finishReason === null) warnings.push(`OpenRouter (${model}) ended its reply without saying it had finished, so it may be incomplete.`);
      messages.push({ role: 'assistant', content: text });
      if (!connectorRoute) conversations.set(session, messages);
      return { text: text.trim(), rawText: text, session, cost,
        ...(finishReason !== 'stop' && { incomplete: true }),
        ...(warnings.length && { warnings }) };
    },
  };
}

// A model or suffix that searches the web whether or not the request asks. spar cannot turn that off.
const alwaysSearches = model => /:online\b|^perplexity\/|^openrouter\/(?:auto|fusion)\b|^@preset\/|(?:^|[/_-])(?:search|deep-research|sonar)(?:$|[/_:.-])/i.test(model);

module.exports = { alwaysSearches, SYSTEM, limitNotice, checkConnectorKey, connectorKeyId, makePlayer, estimateTurn, dollars, knownModel, preflight, prettyName, prices };
