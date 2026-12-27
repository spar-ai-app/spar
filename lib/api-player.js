'use strict';

const budget = require('./anthropic-budget');
const keys = require('./api-keys');
const { validSecret } = require('./api-key-store');
const { redactor } = require('./hub/redact');
const { limitNotice } = require('./openrouter');

const defaultFetch = (...args) => globalThis.fetch(...args);

function testBase(provider, label, keyReader) {
  const base = process.env['SPAR_TEST_' + provider.toUpperCase().replace(/-/g, '_') + '_BASE_URL'];
  if (base === undefined) return null;
  if (keyReader === undefined) throw new Error(`${label} test endpoint requires an injected key reader.`);
  if (!/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?\/?$/.test(base)) {
    throw new Error(`${label} test endpoint must use HTTP on localhost or 127.0.0.1.`);
  }
  return base.replace(/\/$/, '');
}

async function withRequestTimeout(label, signal, run) {
  const controller = new AbortController();
  const abort = () => controller.abort(new Error(`${label} request cancelled.`));
  let timedOut = false;
  const expire = message => {
    timedOut = true;
    controller.abort(new Error(message));
  };
  const total = setTimeout(() => expire(`${label} request timed out.`), budget.requestTimeout);
  let idle;
  const onData = () => {
    clearTimeout(idle);
    idle = setTimeout(() => expire(`${label} stopped sending data.`), 120_000);
    idle.unref();
  };
  total.unref();
  if (signal?.aborted) abort();
  signal?.addEventListener('abort', abort, { once: true });
  onData();
  try { return await run(controller.signal, onData, () => timedOut); }
  finally {
    clearTimeout(total);
    clearTimeout(idle);
    signal?.removeEventListener('abort', abort);
  }
}

function hasKey(provider, keyReader, key) {
  try {
    if (keyReader !== undefined) return validSecret(keyReader()?.trim());
    const selected = key === undefined ? keys.resolveConfigured(provider) : key;
    return selected ? validSecret(keys.read(provider, selected.id, { readOnly: true }).trim())
      : Boolean(keys.checkProvider(provider).legacy?.present());
  } catch { return false; }
}

// The largest reservation that fits in `left` nanodollars when only the output allowance shrinks.
function fitOutput(reservation, { tokens, rate }, left) {
  const over = reservation - left;
  const cut = (over - over % rate) / rate + (over % rate ? 1 : 0);
  return tokens - cut >= budget.minimumOutput ? reservation - cut * rate : null;
}

// An adapter with `output` (its output allowance in tokens and the nanodollars reserved for each) and
// `limit` (the same request with a smaller allowance) can play on what is left of a budget. Both are optional.
function createRunner(adapter, { keyReader, fetch = defaultFetch, alias, key, paths } = {}) {
  const { provider, label } = adapter;
  const managed = keyReader === undefined;
  if (managed && (fetch !== defaultFetch || paths !== undefined)) {
    throw new Error(`An injected ${label} fetch or ledger requires an injected key reader.`);
  }
  let selected = key ?? undefined;
  const withActiveKey = action => keys.withActive(provider, selected.id, action);
  return {
    get key() { return selected; },
    budgetStatus() {
      if (managed && !paths) return null;
      const state = budget.status({ doctor: true, paths });
      return selected && selected.ledgerDir !== 'legacy'
        ? state.replace(label + ' budget:', `${label} budget (${selected.alias}):`)
        : state;
    },
    async run({ model, messages, options = {}, signal, onMode, onStep, onOutput, onWarning }) {
      require('./stop').check();
      const base = testBase(provider, label, keyReader);
      let prepared, reservation, output;
      try {
        prepared = adapter.prepare({ model, messages, options });
        reservation = adapter.bound(prepared);
        output = adapter.output && adapter.limit ? adapter.output(prepared) : null;
      } catch {
        throw new Error(`${label} cost bound is unavailable.`);
      }
      if (!Number.isSafeInteger(reservation) || reservation <= 0) {
        throw new Error(`${label} cost bound is unavailable.`);
      }
      const fit = output ? left => fitOutput(reservation, output, left) : undefined;
      let outputLimit;
      let charged = 0, settled = false;
      const redactPatterns = redactor({ env: {} });
      try {
        if (managed && !paths) {
          selected ??= keys.resolve(provider, alias);
          paths = keys.ledger(provider, selected);
        }
        const result = await budget.charge(model, reservation, () => {
          let secret;
          try {
            secret = (managed ? keys.read(provider, selected.id) : keyReader()).trim();
            if (!validSecret(secret)) throw new Error('invalid key');
          } catch {
            throw Object.assign(new Error(managed
              ? `${label} key unavailable. Run spar players keys list ${provider} and check your key storage.`
              : `${label} key unavailable. ` + keys.keyHelp(provider)), { budgetUnavailable: true, keyProblem: true });
          }
          try {
            onMode?.('think');
            onStep?.('thinking');
          } catch { throw new Error(`${label} request failed.`); }
          return (until, settle, ledgerLabel, reserved = reservation) => withRequestTimeout(label, signal, async (requestSignal, onData, timedOut) => {
            const requestFailed = () => new Error(`${label} request failed.`);
            let url, method, headers, body;
            try {
              if (reserved !== reservation) {
                // The allowance comes from the amount reserved, so the request can never ask for more.
                outputLimit = output.tokens - (reservation - reserved) / output.rate;
                prepared = adapter.limit(prepared, outputLimit);
                reservation = reserved;
                if (adapter.bound(prepared) !== reserved) throw requestFailed();
              }
              ({ url, method, headers, body } = adapter.request(prepared, secret));
              const target = new URL(url);
              if (target.protocol !== 'https:' || target.username || target.password || target.hash) throw requestFailed();
              if (base) url = base + target.pathname + target.search;
            } catch {
              settle({ cost: 0, unsent: true });
              throw requestFailed();
            }
            try {
              requestSignal.throwIfAborted();
              require('./stop').check();
              budget.checkRequestWindow(until, ledgerLabel);
            } catch (error) {
              settle({ cost: 0, unsent: true });
              throw error;
            }
            charged = reservation;
            // A caller that cannot take the notice does not stop a request that is already paid for.
            try { if (outputLimit) onWarning?.(limitNotice(outputLimit, `the ${label} budget`, Boolean(options.previousText))); }
            catch { /* The request goes on. */ }
            let response;
            try { response = await fetch(url, { method, redirect: 'error', signal: requestSignal, headers, body }); }
            catch { throw requestFailed(); }
            // Adapters report every body chunk here, including chunks without visible text.
            const progress = () => {
              onData();
              try { onOutput?.(); } catch { throw requestFailed(); }
            };
            progress();
            if (response.redirected || (response.status >= 300 && response.status < 400)) {
              await response.body?.cancel().catch(() => {});
              throw requestFailed();
            }
            let reply;
            try { reply = await adapter.read(response, { signal: requestSignal, onText: progress }); }
            catch {
              await response.body?.cancel().catch(() => {});
              if (signal?.aborted) throw requestSignal.reason;
              throw requestFailed();
            }
            // Adapters return evidence only from a fully read response, so a cancel after the last byte
            // can settle from that request's own usage. Deadline and idle timeouts keep the debit.
            let actual, exceededBound;
            if (!timedOut() && (!requestSignal.aborted || response.ok)) {
              try { actual = adapter.actual(reply.evidence, prepared); } catch { /* Leave the reservation in place. */ }
            }
            if (Number.isSafeInteger(actual) && actual >= 0) {
              charged = actual;
              const { input, output } = reply.evidence ?? {};
              const count = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
              exceededBound = actual > reservation || adapter.exceedsBound?.(reply.evidence, prepared) === true;
              settle({ cost: actual, input: count(input), output: count(output), ...(exceededBound && { exceededBound }) });
              settled = true;
            }
            if (!response.ok) {
              if (requestSignal.aborted) throw requestFailed();
              const status = Number.isInteger(response.status) && response.status >= 400 && response.status <= 599
                ? ` (HTTP ${response.status})` : '';
              throw Object.assign(new Error(`${label} request failed${status}.`),
                { budgetUnavailable: reply.budgetUnavailable === true, keyProblem: [401, 403].includes(response.status), usageLimit: response.status === 429 });
            }
            const redact = value => redactPatterns(value.split(secret).join('[redacted]'));
            if (signal?.aborted) {
              const partial = redact((options.previousText ?? '') + (reply.text ?? ''));
              const partialCitations = (reply.citations ?? []).map(([citedUrl, title]) => [redact(citedUrl), redact(title)]);
              const reason = requestSignal.reason;
              const error = new Error(reason instanceof Error ? reason.message : `${label} request cancelled.`);
              if (partial.trim()) error.partialText = partial;
              if (partialCitations.length) error.partialCitations = partialCitations;
              throw error;
            }
            // A timeout before the reply ended is an error. The fragment is not kept as a reply.
            if (adapter.endsWithStopReason && timedOut() && !reply.stopReason) throw new Error(requestSignal.reason.message);
            return {
              text: redact(reply.text),
              combined: redact((options.previousText ?? '') + reply.text),
              citations: (reply.citations ?? []).map(([url, title]) => [redact(url), redact(title)]),
              requestId: typeof reply.requestId === 'string' ? redact(reply.requestId) : null,
              stopReason: typeof reply.stopReason === 'string' ? redact(reply.stopReason) : null,
              ...(exceededBound && { exceededBound, billedInput: reply.evidence?.input, billedOutput: reply.evidence?.output }),
              ...(outputLimit && { outputLimit }),
              failed: reply.failed === true || !Number.isSafeInteger(actual) || actual < 0,
            };
          });
        }, paths, managed ? withActiveKey : undefined, onWarning, fit);
        return { ...result, cost: charged };
      } catch (error) {
        const message = managed && error?.code && !error.budgetUnavailable
          ? label + ' budget storage is unavailable. ' + (paths?.command ?? keys.keyHelp(provider))
          : error instanceof Error ? error.message : label + ' request failed.';
        // A paid Fable stopped for its budget says where else Fable is, also in the terminal.
        const hint = managed && provider === 'anthropic' && model === 'claude-fable-5-2' && error?.budgetUnavailable === true &&
          !error.keyProblem ? ' ' + require('./hub/subscription-fable').elsewhere : '';
        const failure = new Error(redactPatterns(message) + hint);
        if (error?.budgetUnavailable === true) failure.budgetUnavailable = true;
        if (error?.usageLimit === true) failure.usageLimit = true;
        if (error?.keyProblem === true) failure.keyProblem = true;
        if (error?.keyRemoved === true) failure.keyRemoved = true;
        if (typeof error?.partialText === 'string' && error.partialText.trim()) failure.partialText = error.partialText;
        if (Array.isArray(error?.partialCitations) && error.partialCitations.length) failure.partialCitations = error.partialCitations;
        failure.cost = charged;
        if (settled) failure.settled = true;
        throw failure;
      }
    },
  };
}

module.exports = { createRunner, hasKey };
