'use strict';

const dns = require('node:dns').promises;
const { isIP } = require('node:net');
const { setTimeout: delay } = require('node:timers/promises');
const { withSlot, held: slotHeld, speed, clampRate, answered, noReply, condition, line } = require('./local-slot');
const { createHash, randomUUID } = require('node:crypto');
const { validHostname } = require('./remote/funnel');
const keys = require('./api-keys');
const { SYSTEM } = require('./openrouter');
const { codeRefusal } = require('./roster');
const { version } = require('../package.json');

const hostRefusal = 'Local players must run on this machine or your tailnet. Use a cloud player for other hosts.';
const schemeRefusal = 'Plain http is allowed only on this machine. Use https with your tailnet name (ending in .ts.net).';
const nameRefusal = 'Use your tailnet name (ending in .ts.net) with https, not an IP address.';
const reserved = new Set('claude codex gemini chatgpt gpt openai google anthropic fable openrouter local'.split(' '));
const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];
// A rejected draft gets one step more. xhigh and max stay.
const nextEffort = level => ({ low: 'medium', medium: 'high', high: 'xhigh' })[level] ?? level;
const failure = (message, code = 'local_response') => Object.assign(new Error(message), { code, local: true });
const unreachable = name => failure(name + ' is unreachable (your PC may be off, asleep, or llama-server is not running). Start it on your PC or pick another player.', 'local_unreachable');

function network(ip) {
  if (isIP(ip) === 6) {
    // URL canonicalizes both expanded and dotted IPv6 input.
    ip = new URL('http://[' + ip + ']').hostname.slice(1, -1);
    if (ip === '::1') return 'loopback';
    if (ip.startsWith('fd7a:115c:a1e0:')) return 'tailnet';
    const mapped = /^::ffff:([a-f0-9]+):([a-f0-9]+)$/.exec(ip);
    if (!mapped) return;
    const high = parseInt(mapped[1], 16), low = parseInt(mapped[2], 16);
    ip = [high >> 8, high & 255, low >> 8, low & 255].join('.');
  }
  if (isIP(ip) !== 4) return;
  const [first, second] = ip.split('.').map(Number);
  if (first === 127) return 'loopback';
  if (first === 100 && second >= 64 && second <= 127) return 'tailnet';
}

function endpoint(value) {
  let url;
  try { url = new URL(value); } catch { throw failure(hostRefusal); }
  if (typeof value !== 'string' || !/^https?:\/\/[^/]/i.test(value) || /[\\@?#\s]/.test(value) ||
      url.username || url.password || !['http:', 'https:'].includes(url.protocol)) throw failure(hostRefusal);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  // Plain http is for loopback only. Anything else needs https and a tailnet name, never a raw IP:
  // 100.64.0.0/10 is also carrier-grade NAT space, so an address there is not proof of a tailnet host.
  const loopback = host === 'localhost' || network(host) === 'loopback';
  if (!loopback && !validHostname(host)) throw failure(network(host) === 'tailnet' ? nameRefusal : hostRefusal);
  if (!loopback && url.protocol !== 'https:') throw failure(schemeRefusal);
  const zone = loopback ? 'loopback' : 'tailnet';
  const base = url.origin + url.pathname.replace(/\/+$/, '').replace(/\/v1$/, '');
  return { host, zone, base };
}

async function address(value) {
  const target = endpoint(value);
  if (isIP(target.host)) return target;
  const answers = await dns.lookup(target.host, { all: true });
  if (!answers.length || answers.some(a => network(a.address) !== target.zone)) throw failure(hostRefusal);
  const pinned = answers.find(a => a.family === 4) || answers[0];
  // Keep the original hostname for TLS and Host. Never resolve it a second time.
  return { ...target, lookup: (_, opts, done) => opts.all ? done(null, [pinned]) : done(null, pinned.address, pinned.family) };
}

// Names Grok and Astra took later. A local player that already has one keeps it, a new one cannot take it.
const taken = new Set(['grok', 'xai', 'astra']);
const aliasRefusal = 'Choose a lowercase local alias that is not a built-in player name.';
function newAlias(alias) {
  if (taken.has(alias)) throw failure(aliasRefusal);
}

function validate(key) {
  endpoint(key.url);
  if (key.maxMinutes !== undefined && (!Number.isInteger(key.maxMinutes) || key.maxMinutes < 1 || key.maxMinutes > 120)) {
    throw failure('Use a whole number from 1 to 120 for --max-minutes.');
  }
  const max = key.maxMinutes ?? 15;
  if (key.maxThinkMinutes !== undefined && (!Number.isInteger(key.maxThinkMinutes) || key.maxThinkMinutes < 1 || key.maxThinkMinutes > max)) {
    throw failure(`Use a whole number from 1 to ${max} for --max-think-minutes.`);
  }
  const printable = text => typeof text === 'string' && text.trim() && !/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(text);
  if (!keys.validAlias(key.alias) || reserved.has(key.alias)) throw failure(aliasRefusal);
  if (!printable(key.model) || !printable(key.displayName) || !Number.isSafeInteger(key.contextTokens) ||
      key.contextTokens < 1 || typeof key.auto !== 'boolean' || key.inputs?.text !== true ||
      key.inputs.images !== false || Object.keys(key.inputs).length !== 2 || key.maxSlots !== 1) {
    throw failure('Invalid local player settings. Check the model, name and context size.');
  }
}

// route: the path of a request with no body. Model discovery is the default.
// sender: the surface asking (chat, code or connector) and, for a turn, the saved match or run id.
async function request(key, secret, body, signal, consume, route = '/v1/models', sender = {}) {
  const name = key.displayName;
  try {
    const target = address(key.url);
    let abort;
    const cancelled = new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
    });
    const { base, lookup } = await Promise.race([target, cancelled])
      .finally(() => signal.removeEventListener('abort', abort));
    signal.throwIfAborted();
    const url = new URL(base + (body ? '/v1/chat/completions' : route));
    const transport = url.protocol === 'https:' ? require('node:https') : require('node:http');
    const res = await new Promise((resolve, reject) => {
      const req = transport.request(url, {
        signal, lookup, agent: false, rejectUnauthorized: true, method: body ? 'POST' : 'GET',
      }, resolve);
      if (typeof sender.connected === 'function') {
        const watch = socket => {
          if (!socket.connecting && !socket.destroyed) sender.connected();
          else socket.once('connect', () => sender.connected());
        };
        if (req.socket) watch(req.socket);
        else req.once('socket', watch);
      }
      // Keep credentials out of the connection options printed by Node HTTP diagnostics.
      req.setHeader('Authorization', 'Bearer ' + secret);
      req.setHeader('Content-Type', 'application/json');
      req.setHeader('User-Agent', `spar/${version} (${sender.client ?? 'chat'})`);
      if (sender.session) req.setHeader('X-Spar-Session', sender.session);
      req.on('error', reject);
      req.end(body && JSON.stringify(body));
    });
    try {
      const status = res.statusCode;
      if (status === 401 || status === 403) throw failure(name + ' rejected the API key. Check spar keys list local.', 'local_auth');
      if (status >= 300 && status < 400) throw failure('Local players do not follow redirects. Check the endpoint URL.');
      if (status === 503) throw Object.assign(failure('Local model is busy.', 'local_busy'), { retryAfter: res.headers['retry-after'] });
      if (status !== 200) throw Object.assign(failure(name + ' returned HTTP ' + status + '. Check the local server.'), { status });
      res.setEncoding('utf8');
      return await consume(res);
    } finally { res.destroy(); }
  } catch (error) {
    if (error.local || (signal?.aborted && error.name === 'AbortError')) throw error;
    throw unreachable(name);
  }
}

const checkLimits = { first: 3000, total: 10_000, pause: 500 };
// Slow or failed checks stay remembered 12 s, longer than the 10 s whole check, so a first result cannot be forgotten while the last check of a list still runs.
const slowOrFailedMemory = 12_000;

// Shared check for /v1/models and /health: one quick try, then one retry within the total window.
async function check(key, secret, route, consume, sender) {
  const start = performance.now();
  const base = endpoint(key.url).base;

  async function attempt(limit) {
    const controller = new AbortController();
    let timer, connected = false, timedOut = false;
    const req = request(key, secret, null, controller.signal, consume, route, {
      ...sender,
      connected: () => { connected = true; },
    });
    // Swallow a late rejection if the timer wins the race and aborts the request.
    req.catch(() => {});
    try {
      const value = await Promise.race([
        req,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(unreachable(key.displayName));
            controller.abort();
          }, limit);
        }),
      ]);
      return { ok: true, value };
    } catch (error) {
      if (!timedOut && error?.code !== 'local_unreachable' && error?.code !== 'local_busy') throw error;
      return { ok: false, error, connected, timedOut };
    } finally {
      clearTimeout(timer);
    }
  }

  const first = await attempt(checkLimits.first);
  if (first.ok) return { slow: false, value: first.value };

  let last = first;
  let remaining = checkLimits.total - (performance.now() - start);
  if (!first.timedOut && checkLimits.pause > 0 && remaining > 0) {
    await delay(Math.min(checkLimits.pause, remaining));
    remaining = checkLimits.total - (performance.now() - start);
  }
  if (remaining > 0) {
    const second = await attempt(remaining);
    if (second.ok) return { slow: false, value: second.value };
    last = second;
  }

  const timedOut = first.timedOut || last.timedOut;
  const busy = first.error?.code === 'local_busy' || last.error?.code === 'local_busy';
  const connectedTimeout = (first.connected && first.timedOut) || (last.connected && last.timedOut);
  const { answered_at } = condition(base);
  const recent = answered_at !== null && Date.now() - answered_at <= 600_000;
  if (busy || connectedTimeout || (timedOut && (recent || slotHeld(base)))) {
    return { slow: true, value: undefined };
  }
  throw last.error;
}

async function models(key, secret, sender) {
  const result = await check(key, secret, '/v1/models', async res => {
    let data = '';
    for await (const chunk of res) data += chunk;
    const model = JSON.parse(data).data?.[0];
    if (!model?.id) throw failure('The local server did not list a model. Check /v1/models.');
    return model;
  }, sender);
  return { slow: result.slow, model: result.value };
}

// Whether the server answers GET /health within the check limits. Starts no model work.
async function health(key, secret, sender) {
  const { slow } = await check(key, secret, '/health', async () => true, sender);
  return { slow };
}

async function settings(alias, options, secret) {
  const { base } = endpoint(options.url);
  const key = { alias, url: base, displayName: options.name ?? alias[0].toUpperCase() + alias.slice(1),
    maxMinutes: options.maxMinutes ?? 15, maxThinkMinutes: options.maxThinkMinutes,
    contextTokens: Number(options.context ?? 262144), model: options.model ?? alias,
    auto: options.auto === 'on', inputs: { text: true, images: false }, maxSlots: 1 };
  validate(key);
  if ([alias, base, key.displayName, key.model].some(value => value.includes(secret))) throw failure('Keep the local key out of endpoint details.');
  if (options.model === undefined) {
    const { model } = await models(key, secret);
    if (!model) throw failure(`${key.displayName} is busy or answers slowly, so spar could not read its model name. Try again, or name the model with --model.`, 'local_slow_check');
    key.model = model.id;
    if (options.context === undefined) key.contextTokens = model.context_length ?? 262144;
  } else await address(base).catch(error => { throw error.local ? error : unreachable(key.displayName); });
  return key;
}

function repeating(text) {
  if (text.length < 6000) return -1;
  const from = text.length - 6000;
  for (let p = 1; p <= 200; p++) {
    let same = true;
    for (let i = from + p; i < text.length; i++) {
      if (text[i] !== text[i - p]) {
        same = false;
        break;
      }
    }
    if (!same) continue;
    let begin = from;
    while (begin > 0 && text[begin - 1 + p] === text[begin - 1]) begin--;
    return begin + p;
  }
  return -1;
}

async function stream(res, clean, onText, provider, received, stats, key) {
  let buffer = '', raw = '', thought = '', finished = false;
  let rawChecked = 0, thoughtSeen = 0, thoughtChecked = 0;
  const incomplete = () => failure('The local reply was incomplete. Try again.');
  for await (const chunk of res) {
    received();
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') {
        if (!finished || !raw.trim()) throw incomplete();
        const text = clean(raw);
        onText?.(text);
        return text;
      }
      let event;
      try { event = JSON.parse(data); } catch { throw incomplete(); }
      if (!event || event.error) throw incomplete();
      if (typeof event.id === 'string') provider.completion_id = clean(event.id);
      if (typeof event.model === 'string') provider.model = provider.reported_model = clean(event.model);
      if (event.usage) provider.usage = Object.fromEntries(['prompt_tokens', 'completion_tokens', 'total_tokens']
        .filter(k => Number.isSafeInteger(event.usage[k])).map(k => [k, event.usage[k]]));
      if (event.timings) {
        const { prompt_per_second, predicted_per_second, prompt_n, prompt_ms, predicted_n, predicted_ms } = event.timings;
        const prompt = positive(prompt_per_second) ? prompt_per_second : rate(prompt_n, prompt_ms);
        const output = positive(predicted_per_second) ? predicted_per_second : rate(predicted_n, predicted_ms);
        if (Number.isSafeInteger(prompt_n) && prompt_n >= 256 && positive(prompt)) stats.prompt = prompt;
        if (positive(output)) stats.output = output;
      }
      const choice = event.choices?.[0];
      const { reasoning_content: reasoning, content } = choice?.delta ?? {};
      if (typeof reasoning === 'string' && reasoning) {
        if (!stats.answered) {
          stats.thought += Buffer.byteLength(reasoning);
          stats.wrote?.();
          stats.thinking();
        }
        thought += reasoning;
        thoughtSeen += reasoning.length;
        if (thought.length > 12000) thought = thought.slice(-12000);
        if (thoughtSeen >= thoughtChecked + 2000) {
          thoughtChecked = thoughtSeen;
          if (repeating(thought) >= 0) {
            if (stats.answered) {
              throw Object.assign(failure(`${key.displayName} repeated the same short thought again and again, so spar stopped it. What it wrote before that is kept.`, 'local_length'), { partialText: clean(raw).trim() });
            }
            throw Object.assign(failure(`${key.displayName} repeated the same short thought again and again without an answer, so spar stopped it. Try again, or ask in a shorter way.`, 'local_length'), { partialText: '' });
          }
        }
      }
      if (choice?.finish_reason) finished = choice.finish_reason === 'stop';
      if (typeof content === 'string' && content) {
        raw += content;
        stats.bytes += Buffer.byteLength(content);
        stats.first ??= performance.now();
        stats.wrote?.();
        if (raw.length >= rawChecked + 2000) {
          rawChecked = raw.length;
          const index = repeating(raw);
          if (index >= 0) {
            throw Object.assign(failure(`${key.displayName} repeated the same short piece again and again, so spar stopped it. What it wrote before that is kept.`, 'local_length'), { partialText: clean(raw.slice(0, index)).trim() });
          }
        }
        if (!stats.answered && content.trim()) {
          stats.answered = true;
          stats.answer();
        }
        if (stats.answered) onText?.(clean(raw, true));
      }
      if (choice?.finish_reason === 'length') {
        const count = provider.usage?.completion_tokens ?? stats.cap ?? 'about ' + tokens(stats.thought + stats.bytes);
        // The part that came goes with the error, for a caller that does not read the text as it streams.
        throw Object.assign(failure(`The local reply reached the model limit (${count} tokens). Try a shorter request. ` +
          advice(key, key.maxMinutes * 2), 'local_length'), { partialText: clean(raw).trim() });
      }
    }
  }
  throw incomplete();
}

const positive = n => Number.isFinite(n) && n > 0;
const rate = (count, ms) => positive(count) && positive(ms) ? count * 1000 / ms : undefined;
const tokens = bytes => Math.ceil(bytes / 3);
const thousands = count => Math.ceil(count / 1000) + 'k';

function recordSpeed(base, stats, usage) {
  const previous = speed(base);
  const sample = {};
  const output = stats.output ?? rate(usage?.completion_tokens, performance.now() - stats.first);
  for (const [field, value] of Object.entries({ prompt: stats.prompt, output })) {
    const old = previous?.[field];
    // Clamp the new sample before it is averaged in. The old rate was already cleaned on read.
    if (positive(value)) sample[field] = positive(old) ? old + 0.3 * (clampRate(value) - old) : clampRate(value);
    else if (positive(old)) sample[field] = old;
  }
  if (Object.keys(sample).length) speed(base, sample);
}

function advice(key, minutes) {
  const limit = key.maxMinutes;
  if (limit === 120) return 'Shorten the prompt or pick another player.';
  const next = Math.min(120, Math.max(limit + 1, minutes));
  return `Raise the limit with spar keys set local@${key.alias} --max-minutes ${next} or pick another player.`;
}

function estimate(key, bytes) {
  const rates = speed(endpoint(key.url).base);
  const measured = positive(rates?.prompt) && positive(rates?.output);
  const count = tokens(bytes);
  const seconds = count / (positive(rates?.prompt) ? rates.prompt : 20) + 256 / (positive(rates?.output) ? rates.output : 8);
  const limit = key.maxMinutes;
  if (seconds <= limit * 60) return null;
  const minutes = Math.ceil(seconds / 60);
  const time = `about ${minutes} min${measured ? '' : ' (estimated)'}`;
  return { reason: `prompt likely too slow (${time})`,
    warning: `This prompt is about ${thousands(count)} tokens; ${key.displayName} may need ${time}, longer than its ${limit} min limit. ` + advice(key, minutes) };
}

function timeout(key, kind, ms, count, stats) {
  if (kind === 'think') {
    const next = Math.min(key.maxMinutes, keys.thinkMinutes(key) * 2);
    return failure(`${key.displayName} thought for ${keys.thinkMinutes(key)} min (about ${tokens(stats.thought)} tokens) without starting its answer. ` +
      `Ask for a short direct answer, or raise the limit with spar keys set local@${key.alias} --max-think-minutes ${next}.`, 'local_think_timeout');
  }
  const [message, code] = {
    queue: ['stayed busy too long', 'local_slot_timeout'],
    prefill: ['took too long to start replying', 'local_prefill_timeout'],
    idle: ['stopped replying', 'local_idle_timeout'],
    total: ['took too long to reply', 'deadline'],
  }[kind];
  const written = (tokens(stats.bytes) / 1000).toFixed(1);
  const duration = ms < 60_000 ? ms / 1000 + ' s' : ms / 60_000 + ' min';
  const hint = kind === 'total' || kind === 'prefill' && ms < 300_000 ? advice(key, key.maxMinutes * 2)
    : 'Try a shorter prompt or pick another player.';
  return failure(`${key.displayName} ${message} (${duration} ${kind} limit reached; prompt about ${thousands(count)} tokens, ${written}k tokens written). ${hint}`, code);
}

const probes = new Map();

async function probe(key, secret, sender) {
  const id = createHash('sha256').update(JSON.stringify([key.id, key.url, secret])).digest('hex');
  const cached = probes.get(id);
  if (cached && performance.now() < cached.until) return cached.result;
  for (const [entry, value] of probes) if (value.until <= performance.now()) probes.delete(entry);
  const entry = { until: performance.now() + 30_000 };
  entry.result = models(key, secret, sender).then(
    ({ slow }) => {
      if (slow) entry.until = performance.now() + slowOrFailedMemory;
      return { slow };
    },
    error => {
      entry.until = performance.now() + slowOrFailedMemory;
      throw error;
    },
  );
  probes.set(id, entry);
  return entry.result;
}

// One health check per endpoint and key every 30 seconds (12 s for missed or slow checks), shared by
// every listing, plan and start. The entry has ok, slow and done, a promise for ok that never rejects.
const reach = new Map();

// The fingerprint of each stored key by its id, never the key. A stored key does not change under its id.
const fingerprints = new Map();

// With start false, only an unexpired result is returned, no key is read and no check is started.
function reachability(key, read, start = true, sender) {
  const base = endpoint(key.url).base;
  // A key not read yet, or one that cannot be read, has its id stand in for its fingerprint.
  const slot = () => JSON.stringify([base, fingerprints.get(key.id) ?? key.id]);
  const remembered = () => {
    const entry = reach.get(slot());
    return entry && performance.now() < entry.until ? entry : undefined;
  };
  let cached = remembered();
  if (cached || !start) return cached;
  // Reading a key can start a program, so one read serves the fingerprint and the request.
  let secret, unread;
  try {
    secret = read();
    fingerprints.set(key.id, createHash('sha256').update(secret).digest('hex'));
  } catch (error) { unread = error; }
  // Another key id with the same secret may have been checked already.
  cached = remembered();
  if (cached) return cached;
  const id = slot();
  for (const [entry, value] of reach) if (value.until <= performance.now()) reach.delete(entry);
  const entry = { until: performance.now() + 30_000, ok: undefined, slow: false };
  // code: why a failed check failed (local_auth when the server refused the key), for the roster notice.
  entry.done = Promise.resolve()
    .then(() => { if (unread) throw unread; return health(key, secret, sender); })
    .then(({ slow }) => {
      entry.slow = slow;
      if (slow) entry.until = performance.now() + slowOrFailedMemory;
      return true;
    }, error => {
      entry.code = error?.code;
      entry.until = performance.now() + slowOrFailedMemory;
      return false;
    })
    .then(ok => { entry.ok = ok; return ok; });
  reach.set(id, entry);
  return entry;
}

function retryDelay(header, backoff) {
  const retryMs = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  const jitter = Math.min(10_000, backoff * (1 + Math.random() * 0.25));
  return Math.max(jitter, retryMs > 0 ? retryMs : 0);
}

const inLine = new Set();

async function localTurn(key, read, body, consume, options) {
  const { signal, onMode, onStep, onOutput, onWait, sender } = options;
  const name = key.displayName;
  const totalMs = key.maxMinutes * 60_000;
  const budget = { queue: Math.max(600_000, totalMs + 60_000), prefill: Math.min(300_000, totalMs), idle: 120_000,
    think: keys.thinkMinutes(key) * 60_000, total: totalMs, backoff: 2000, slowError: 60_000, ...options.localLimits };
  const bytes = body.messages.reduce((n, message) => n + Buffer.byteLength(message.content), 0);
  const forecast = estimate(key, bytes);
  if (forecast) {
    if (options.autoPicked) throw failure(`skipped: ${name}, ${forecast.reason}`, 'local_slow');
    options.onWarning?.(forecast.warning);
  }
  const stats = { bytes: 0, thought: 0 };
  const base = endpoint(key.url).base;
  let started = performance.now();
  let lineSince;
  let waiting = false, announced = false;
  const busy = () => timeout(key, 'queue', budget.queue, tokens(bytes), stats);
  const lineBusy = () => failure(
    `${name} stayed busy too long: another order on this computer is using ${name}, waited ${waitedText(performance.now() - lineSince)}. Try again later or pick another player.`,
    'local_slot_timeout',
  );
  const stoppedText = () => `The turn was stopped while waiting: another order on this computer is using ${name}, waited ${waitedText(performance.now() - lineSince)}.`;
  function setWaiting(value) {
    if (waiting === value) return;
    waiting = value;
    onWait?.(value ? name : null);
    onMode?.(value ? 'wait' : 'think');
    if (value && !announced) {
      announced = true;
      onStep?.('waiting for ' + name);
    }
  }
  async function wait(ms, moved) {
    if (typeof moved === 'boolean' && lineSince === undefined) {
      lineSince = performance.now();
      inLine.add(stoppedText);
    }
    if (moved) started = performance.now();
    setWaiting(true);
    const end = performance.now() + ms;
    do {
      const left = budget.queue - (performance.now() - started);
      if (left <= 0) throw typeof moved === 'boolean' ? lineBusy() : busy();
      await delay(Math.min(10_000, left, Math.max(1, end - performance.now())), undefined, { signal });
      onOutput?.();
      if (performance.now() - started >= budget.queue) {
        if (moved === undefined) throw busy();
        // Let withSlot re-check the queue head once at the deadline before giving up.
        return;
      }
    } while (performance.now() < end);
  }

  async function send(lost, progress) {
    inLine.delete(stoppedText);
    lineSince = undefined;
    started = performance.now();
    setWaiting(false);
    let backoff = budget.backoff;
    // When a request refused for its effort level was sent. The one sent again gets only what is left.
    let since;
    let writing = false, lastAnswered = -Infinity;
    const markAnswered = () => {
      const now = performance.now();
      if (!writing) {
        writing = true;
        answered(base);
        progress('writing');
        lastAnswered = now;
      } else if (now - lastAnswered >= 60_000) {
        answered(base);
        lastAnswered = now;
      }
    };
    // Input plus 65536 can exceed the window, and a server that checks both refuses the turn.
    // The estimate is careful (three bytes to a token), so a prompt that seems to fill the window still gets a short answer; prompts that lib/roster.js accepts always leave at least 16,384 or half the window.
    const usedTokens = tokens(bytes) + 16 * body.messages.length;
    const quarter = Math.floor(key.contextTokens / 4);
    const room = Math.max(key.contextTokens - usedTokens, Math.min(8192, quarter));
    const limit = Math.max(512, Math.min(65536, quarter, room));
    for (;;) {
      signal?.throwIfAborted();
      lost.throwIfAborted();
      require('./stop').check();
      const secret = read();
      const used = since === undefined ? 0 : performance.now() - since;
      for (const kind of ['total', 'prefill']) {
        if (used >= budget[kind]) throw timeout(key, kind, budget[kind], tokens(bytes), stats);
      }
      const control = new AbortController();
      const cancel = () => control.abort(lost.reason ?? signal?.reason);
      signal?.addEventListener('abort', cancel, { once: true });
      lost.addEventListener('abort', cancel, { once: true });
      const output = speed(base)?.output;
      if (positive(output)) {
        stats.cap = Math.min(limit, Math.max(512, Math.ceil(budget.total / 1000 * output * 1.25)));
      } else {
        stats.cap = limit;
      }
      body.max_tokens = stats.cap;
      const expire = (kind, spent = 0) => setTimeout(() => control.abort(timeout(key, kind, budget[kind], tokens(bytes), stats)), budget[kind] - spent);
      let gotText = false;
      stats.wrote = () => {
        gotText = true;
        markAnswered();
      };
      // Reasoning keeps the connection alive but must not extend the thinking deadline.
      let thinking, lastUpdate;
      stats.thinking = () => {
        const now = performance.now();
        if (!thinking) {
          stats.first = now;
          thinking = expire('think');
        }
        if (lastUpdate === undefined || now - lastUpdate >= 10_000) {
          lastUpdate = now;
          onOutput?.(`${name} is thinking (about ${tokens(stats.thought)} tokens, ${Math.floor((now - stats.first) / 1000)} s)`);
        }
      };
      // A null update clears progress when the first answer text arrives.
      stats.answer = () => {
        clearTimeout(thinking);
        if (thinking) onOutput?.(null);
      };
      const sent = performance.now();
      let silence = expire('prefill', used);
      const total = expire('total', used);
      let retry;
      try {
        return await request(key, secret, body, control.signal, res => {
          setWaiting(false);
          return consume(res, () => {
            clearTimeout(silence);
            silence = expire('idle');
            onOutput?.();
          }, stats);
        }, undefined, sender);
      } catch (error) {
        const cause = control.signal.aborted ? control.signal.reason : error;
        const silent = !gotText && !signal?.aborted && !lost.aborted;
        const measured = speed(base)?.prompt;
        const promptRate = positive(measured) ? measured : 20;
        const prefillMiss = silent && control.signal.aborted && cause?.code === 'local_prefill_timeout' &&
          tokens(bytes) / promptRate * 1000 <= budget.prefill / 2;
        const slowServerError = silent && !control.signal.aborted &&
          error.status >= 500 && error.status !== 503 && performance.now() - sent >= budget.slowError;
        if (prefillMiss || slowServerError) {
          if (noReply(base) === 2) {
            options.onWarning?.(`${name} may be stuck: its last 2 turns got no answer at all, although its server says it is ready. Check or restart the model on its computer.`);
          }
        }
        if (control.signal.aborted) throw control.signal.reason;
        // The level is optional. A server that refuses the field or the level is asked once more without it.
        if (!slowServerError && body.reasoning_effort && [400, 422, 500].includes(error.status)) { delete body.reasoning_effort; since = sent; continue; }
        if (error.code !== 'local_busy') throw error;
        since = undefined; // After the wait the request has its full limits, as every retry after busy does.
        retry = retryDelay(error.retryAfter, backoff);
        backoff = Math.min(10_000, backoff * 2);
      } finally {
        clearTimeout(thinking);
        clearTimeout(total);
        clearTimeout(silence);
        signal?.removeEventListener('abort', cancel);
        lost.removeEventListener('abort', cancel);
      }
      progress('waiting');
      await wait(retry);
      progress('started');
    }
  }

  signal?.throwIfAborted();
  try {
    return await withSlot(base, signal, wait, send);
  } catch (error) {
    if (lineSince !== undefined && signal?.aborted) {
      try {
        options.onWarning?.(stoppedText());
      } catch {}
    }
    throw error;
  } finally {
    inLine.delete(stoppedText);
    setWaiting(false);
  }
}

function makePlayer(alias, { client = 'chat' } = {}) {
  const key = keys.resolve('local', alias);
  const id = 'local:' + key.alias;
  const runs_on = endpoint(key.url).zone === 'loopback' ? 'this machine (local)' : 'your PC (tailnet-only)';
  const descriptor = { id, kind: 'local', via: 'local_openai', billing: 'local', cost_usd: 0, runs_on,
    model_class: 'local_chat', max_minutes: key.maxMinutes, max_think_minutes: keys.thinkMinutes(key),
    inputs: key.inputs, session: { kind: 'stateless_http', max_slots: 1 }, context_tokens: key.contextTokens };
  const read = () => keys.read('local', key.id, { endpoint: key.url, readOnly: true });
  const sessions = new Map();
  let takesEffort = true; // false once this server has refused a level
  const base = endpoint(key.url).base;
  return { ...descriptor, descriptor, api: true, noWeb: true, model: key.model, color: 'blue', name: key.displayName,
    // Whether spar may pick this player on its own (spar keys auto local <alias> on|off).
    auto: key.auto, estimate: bytes => estimate(key, bytes),
    // Names from before a rename.
    aliases: key.aliases ?? [],
    // Whether a turn on this machine holds the endpoint's one slot right now.
    busy: () => slotHeld(base),
    standing: () => {
      try {
        const { stuck, retry_at, failures, failed_at, answered_at } = condition(base);
        const { playing, waiting } = line(base);
        return {
          stuck,
          resting: Boolean(stuck && retry_at !== null && Date.now() < retry_at),
          failures,
          failed_at,
          answered_at,
          playing,
          waiting,
        };
      } catch {
        return { stuck: false, resting: false, failures: 0, failed_at: null, answered_at: null, playing: null, waiting: 0 };
      }
    },
    probe: async () => probe(key, read(), { client }),
    reachable: start => reachability(key, read, start, { client }),
    async play(options) {
      const { prompt, resume, onText, provenance, code } = options;
      if (code) throw failure(codeRefusal(id));
      const clean = keys.localRedactor();
      const session = resume || randomUUID();
      const messages = sessions.get(session) || [{ role: 'system', content: SYSTEM }];
      const next = [...messages, { role: 'user', content: clean(prompt) }];
      const provider = provenance || {};
      Object.assign(provider, { requested_model: key.model, system_prompt: SYSTEM, billing: 'local', cost_usd: 0 });
      // Fast chat runs pass a level meant for cloud players. Chat keeps the server's own level.
      const wanted = options.connector ? undefined : options.effort;
      const asked = takesEffort ? wanted : undefined;
      if (wanted) provider.reasoning_effort = asked ?? null;
      const body = { model: key.model, messages: next, stream: true, stream_options: { include_usage: true },
        ...(asked && { reasoning_effort: asked }) };
      let written = '';
      const show = text => { written = text; onText?.(text); };
      const rawText = await localTurn(key, read, body, async (res, received, stats) => {
        // A reply to the request without the level shows that the level was what the server refused.
        if (asked && !body.reasoning_effort) {
          takesEffort = false;
          provider.reasoning_effort = null;
          options.onWarning?.(`${key.displayName}'s server refused effort ${asked}. It answers at the server's own level.`);
        }
        const text = await stream(res, clean, show, provider, received, stats, key);
        recordSpeed(base, stats, provider.usage);
        return text;
      }, { ...options, sender: { client, session: options.matchId } }).catch(error => {
        // Alone, the text from before the stream broke is kept.
        if (options.solo && written.trim()) error.partialText ??= written.trim();
        throw error;
      });
      sessions.set(session, [...next, { role: 'assistant', content: rawText }]);
      return { text: rawText.trim(), rawText, session, cost: 0 };
    } };
}

function waitedText(ms) {
  if (ms < 1000) return 'less than 1 s';
  if (ms < 120000) return `${Math.floor(ms / 1000)} s`;
  return `${Math.floor(ms / 60000)} min`;
}

module.exports = { newAlias, address, endpoint, validate, settings, makePlayer, codeRefusal, efforts, nextEffort, checkLimits, repeating, waitedText, lineWaits: () => [...inLine].map(text => text()) };
