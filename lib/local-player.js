'use strict';

const dns = require('node:dns').promises;
const { isIP } = require('node:net');
const { setTimeout: delay } = require('node:timers/promises');
const { withSlot, held: slotHeld } = require('./local-slot');
const { createHash, randomUUID } = require('node:crypto');
const { validHostname } = require('./remote/funnel');
const keys = require('./api-keys');
const { SYSTEM } = require('./openrouter');

const codeRefusal = 'Local players can only play chat matches.';
const hostRefusal = 'Local players must run on this machine or your tailnet. Use a cloud player for other hosts.';
const schemeRefusal = 'Plain http is allowed only on this machine. Use https with your tailnet name (ending in .ts.net).';
const nameRefusal = 'Use your tailnet name (ending in .ts.net) with https, not an IP address.';
const reserved = new Set('claude codex gemini chatgpt gpt openai google anthropic fable openrouter local'.split(' '));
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

function validate(key) {
  endpoint(key.url);
  const printable = text => typeof text === 'string' && text.trim() && !/[\x00-\x1f\x7f]/.test(text);
  if (!keys.validAlias(key.alias) || reserved.has(key.alias)) throw failure('Choose a lowercase local alias that is not a built-in player name.');
  if (!printable(key.model) || !printable(key.displayName) || !Number.isSafeInteger(key.contextTokens) ||
      key.contextTokens < 1 || typeof key.auto !== 'boolean' || key.inputs?.text !== true ||
      key.inputs.images !== false || Object.keys(key.inputs).length !== 2 || key.maxSlots !== 1) {
    throw failure('Invalid local player settings. Check the model, name and context size.');
  }
}

// route: the path of a request with no body. Model discovery is the default.
async function request(key, secret, body, signal, consume, route = '/v1/models') {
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
      // Keep credentials out of the connection options printed by Node HTTP diagnostics.
      req.setHeader('Authorization', 'Bearer ' + secret);
      req.setHeader('Content-Type', 'application/json');
      req.on('error', reject);
      req.end(body && JSON.stringify(body));
    });
    try {
      const status = res.statusCode;
      if (status === 401 || status === 403) throw failure(name + ' rejected the API key. Check spar keys list local.', 'local_auth');
      if (status >= 300 && status < 400) throw failure('Local players do not follow redirects. Check the endpoint URL.');
      if (body && status === 503) throw Object.assign(failure('Local model is busy.', 'local_busy'), { retryAfter: res.headers['retry-after'] });
      if (status !== 200) throw failure(name + ' returned HTTP ' + status + '. Check the local server.');
      res.setEncoding('utf8');
      return await consume(res);
    } finally { res.destroy(); }
  } catch (error) {
    if (error.local || (signal?.aborted && error.name === 'AbortError')) throw error;
    throw unreachable(name);
  }
}

async function models(key, secret) {
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([
      request(key, secret, null, controller.signal, async res => {
        let data = '';
        for await (const chunk of res) data += chunk;
        const model = JSON.parse(data).data?.[0];
        if (!model?.id) throw failure('The local server did not list a model. Check /v1/models.');
        return model;
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => { reject(unreachable(key.displayName)); controller.abort(); }, 3000);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

// Whether the server answers GET /health, within three seconds. Starts no model work.
async function health(key, secret) {
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([
      request(key, secret, null, controller.signal, async () => true, '/health'),
      new Promise((_, reject) => {
        timer = setTimeout(() => { reject(unreachable(key.displayName)); controller.abort(); }, 3000);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

async function settings(alias, options, secret) {
  const { base } = endpoint(options.url);
  const key = { alias, url: base, displayName: options.name ?? alias[0].toUpperCase() + alias.slice(1),
    contextTokens: Number(options.context ?? 262144), model: options.model ?? alias,
    auto: options.auto === 'on', inputs: { text: true, images: false }, maxSlots: 1 };
  validate(key);
  if ([alias, base, key.displayName, key.model].some(value => value.includes(secret))) throw failure('Keep the local key out of endpoint details.');
  if (options.model === undefined) {
    const model = await models(key, secret);
    key.model = model.id;
    if (options.context === undefined) key.contextTokens = model.context_length ?? 262144;
  } else await address(base).catch(error => { throw error.local ? error : unreachable(key.displayName); });
  return key;
}

async function stream(res, clean, onText, provider, received) {
  let buffer = '', raw = '', finished = false;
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
      const choice = event.choices?.[0];
      if (choice?.finish_reason === 'length') throw failure('The local reply reached the model limit. Try a shorter request.');
      if (choice?.finish_reason) finished = choice.finish_reason === 'stop';
      if (typeof choice?.delta?.content === 'string') {
        raw += choice.delta.content;
        onText?.(clean(raw, true));
      }
    }
  }
  throw incomplete();
}

const limits = { queue: 600_000, prefill: 300_000, idle: 120_000, total: 900_000, backoff: 2000 };
const probes = new Map();

async function probe(key, secret) {
  const id = createHash('sha256').update(JSON.stringify([key.id, key.url, secret])).digest('hex');
  const cached = probes.get(id);
  if (cached && performance.now() < cached.until) return cached.result;
  for (const [entry, value] of probes) if (value.until <= performance.now()) probes.delete(entry);
  const result = models(key, secret);
  probes.set(id, { result, until: performance.now() + 30_000 });
  return result;
}

// One health check per endpoint every 30 seconds, shared by every listing, plan and start. The entry
// has ok (true or false once the check ends) and done, a promise for ok that never rejects.
const reach = new Map();

// With start false, only an unexpired result is returned and no check is started.
function reachability(key, read, start = true) {
  const base = endpoint(key.url).base;
  const cached = reach.get(base);
  if (cached && performance.now() < cached.until) return cached;
  if (!start) return undefined;
  for (const [entry, value] of reach) if (value.until <= performance.now()) reach.delete(entry);
  const entry = { until: performance.now() + 30_000, ok: undefined };
  // code: why a failed check failed (local_auth when the server refused the key), for the roster notice.
  entry.done = Promise.resolve().then(() => health(key, read())).then(() => true, error => { entry.code = error?.code; return false; })
    .then(ok => { entry.ok = ok; return ok; });
  reach.set(base, entry);
  return entry;
}

function retryDelay(header, backoff) {
  const retryMs = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  const jitter = Math.min(10_000, backoff * (1 + Math.random() * 0.25));
  return Math.max(jitter, retryMs > 0 ? retryMs : 0);
}

async function localTurn(key, read, body, consume, options) {
  const { signal, onMode, onStep, onOutput, onWait } = options;
  const name = key.displayName;
  const budget = { ...limits, ...options.localLimits };
  const started = performance.now();
  let waiting = false, announced = false;
  const busy = () => failure(name + ' stayed busy too long.', 'local_slot_timeout');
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
  async function wait(ms) {
    setWaiting(true);
    const end = performance.now() + ms;
    do {
      const left = budget.queue - (performance.now() - started);
      if (left <= 0) throw busy();
      await delay(Math.min(10_000, left, Math.max(1, end - performance.now())), undefined, { signal });
      onOutput?.();
      if (performance.now() - started >= budget.queue) throw busy();
    } while (performance.now() < end);
  }

  async function send(lost) {
    setWaiting(false);
    let backoff = budget.backoff;
    for (;;) {
      signal?.throwIfAborted();
      lost.throwIfAborted();
      const secret = read();
      const control = new AbortController();
      const cancel = () => control.abort(lost.reason ?? signal?.reason);
      signal?.addEventListener('abort', cancel, { once: true });
      lost.addEventListener('abort', cancel, { once: true });
      const expire = (ms, message, code) => setTimeout(() => control.abort(failure(name + message, code)), ms);
      let silence = expire(budget.prefill, ' took too long to start replying. Try again.', 'local_prefill_timeout');
      const total = expire(budget.total, ' took too long to reply. Try again.', 'deadline');
      let retry;
      try {
        return await request(key, secret, body, control.signal, res => {
          setWaiting(false);
          return consume(res, () => {
            clearTimeout(silence);
            silence = expire(budget.idle, ' stopped replying. Try again.', 'local_idle_timeout');
            onOutput?.();
          });
        });
      } catch (error) {
        if (control.signal.aborted) throw control.signal.reason;
        if (error.code !== 'local_busy') throw error;
        retry = retryDelay(error.retryAfter, backoff);
        backoff = Math.min(10_000, backoff * 2);
      } finally {
        clearTimeout(total);
        clearTimeout(silence);
        signal?.removeEventListener('abort', cancel);
        lost.removeEventListener('abort', cancel);
      }
      await wait(retry);
    }
  }

  signal?.throwIfAborted();
  try { return await withSlot(endpoint(key.url).base, signal, wait, send); }
  finally { setWaiting(false); }
}

function makePlayer(alias) {
  const key = keys.resolve('local', alias);
  const id = 'local:' + alias;
  const runs_on = endpoint(key.url).zone === 'loopback' ? 'this machine (local)' : 'your PC (tailnet-only)';
  const descriptor = { id, kind: 'local', via: 'local_openai', billing: 'local', cost_usd: 0, runs_on,
    model_class: 'local_chat', inputs: key.inputs, session: { kind: 'stateless_http', max_slots: 1 }, context_tokens: key.contextTokens };
  const read = () => keys.read('local', key.id, { endpoint: key.url, readOnly: true });
  const sessions = new Map();
  const base = endpoint(key.url).base;
  return { ...descriptor, descriptor, api: true, noWeb: true, model: key.model, color: 'blue', name: key.displayName,
    // Whether spar may pick this player on its own (spar keys auto local <alias> on|off).
    auto: key.auto,
    // Whether a turn on this machine holds the endpoint's one slot right now.
    busy: () => slotHeld(base),
    probe: async () => { await probe(key, read()); },
    reachable: start => reachability(key, read, start),
    async play(options) {
      const { prompt, resume, onText, provenance, code } = options;
      if (code) throw failure(codeRefusal);
      const clean = keys.localRedactor();
      const session = resume || randomUUID();
      const messages = sessions.get(session) || [{ role: 'system', content: SYSTEM }];
      const next = [...messages, { role: 'user', content: clean(prompt) }];
      const provider = provenance || {};
      Object.assign(provider, { requested_model: key.model, system_prompt: SYSTEM, billing: 'local', cost_usd: 0 });
      const body = { model: key.model, messages: next, stream: true, stream_options: { include_usage: true } };
      const rawText = await localTurn(key, read, body, (res, received) => stream(res, clean, onText, provider, received), options);
      sessions.set(session, [...next, { role: 'assistant', content: rawText }]);
      return { text: rawText.trim(), rawText, session, cost: 0 };
    } };
}

module.exports = { address, endpoint, validate, settings, makePlayer, codeRefusal };
