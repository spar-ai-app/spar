'use strict';

const { randomUUID } = require('node:crypto');
const { SYSTEM } = require('./openrouter');
const { scale } = require('./anthropic-budget');
const api = require('./api-player');

const provider = 'openai';
const label = 'OpenAI API';
const catalog = Object.freeze({
  'gpt-6-luna': Object.freeze({
    name: 'GPT-6 Luna', maxInputTokens: 922000, maxOutputTokens: 128000, longContextThreshold: 272000,
    // Cache-write ceiling for input and standard output, in nanodollars per token.
    inputRate: 125, outputRate: 500, longInputRate: 250, longOutputRate: 750,
  }),
});
const models = Object.keys(catalog);
const efforts = [];
const codeRefusal = 'OpenAI API players can only play chat matches.';
const usageUnavailable = 'OpenAI API cost reserved, final usage unavailable.';
const unexpectedTier = 'OpenAI API used an unexpected service tier; the full reservation was kept.';

// The input is always reserved at the model's maximum, with or without a prompt.
function reservationFor(model, _input, _web, maxOutputTokens = catalog[model].maxOutputTokens) {
  const { maxInputTokens, longInputRate, longOutputRate } = catalog[model];
  return maxInputTokens * longInputRate + maxOutputTokens * longOutputRate;
}

const count = value => Number.isSafeInteger(value) && value >= 0;

function usageEvidence(usage) {
  const { input_tokens: input, output_tokens: output, total_tokens: total } = usage ?? {};
  const cached = usage?.input_tokens_details?.cached_tokens;
  const reasoning = usage?.output_tokens_details?.reasoning_tokens;
  if (![input, output, total, cached, reasoning].every(count) || total !== input + output ||
      cached > input || reasoning > output) return null;
  return { input, output };
}

async function read(response, { signal, onText }) {
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    if (response.ok) throw new Error('Unexpected response status');
    return { budgetUnavailable: response.status === 401 || response.status === 403 };
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '', buffer = '', data = [], evidence = null, stopReason = null;
  try {
    for await (const chunk of response.body) {
      onText();
      buffer += decoder.decode(chunk, { stream: true });
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        if (line.startsWith('data:')) {
          data.push(line.slice(5).replace(/^ /, ''));
        } else if (!line && data.length) {
          const event = JSON.parse(data.join('\n'));
          data = [];
          if (typeof event?.type !== 'string' || stopReason || event.error || event.type === 'error' ||
              event.type === 'response.failed') throw new Error('Invalid stream event');
          if (event.type === 'response.output_text.delta') {
            if (typeof event.delta !== 'string') throw new Error('Invalid text delta');
            text += event.delta;
          }
          if (event.type === 'response.completed' || event.type === 'response.incomplete') {
            const { response: terminal } = event;
            const expectedStatus = event.type === 'response.completed' ? 'completed' : 'incomplete';
            if (terminal?.error || (terminal?.status !== undefined && terminal.status !== expectedStatus)) {
              throw new Error('Invalid terminal response');
            }
            const tier = terminal?.service_tier;
            stopReason = event.type;
            if (tier !== undefined && tier !== 'default') stopReason += ':unexpected_tier';
            else evidence = usageEvidence(terminal?.usage);
          }
        }
      }
    }
    if ((buffer + decoder.decode()).trim() || data.length || signal.aborted) evidence = null;
  } catch {
    evidence = null;
    await response.body?.cancel().catch(() => {});
  }
  return { text, stopReason, evidence };
}

const adapter = {
  provider, label,
  catalog: { models: catalog, priceRevision: '2026-12-13 developers.openai.com pricing',
    capabilities: { web: false, code: false, efforts } },
  prepare({ model, messages }) {
    const withOutput = maxOutputTokens => ({ model, maxOutputTokens, withOutput, body: JSON.stringify({
      model,
      instructions: SYSTEM,
      input: messages.map(({ role, content }) => ({ role, content })),
      stream: true,
      store: false,
      service_tier: 'default',
      max_output_tokens: maxOutputTokens,
      reasoning: { effort: 'none' },
    }) });
    return withOutput(catalog[model].maxOutputTokens);
  },
  bound: ({ model, maxOutputTokens }) => reservationFor(model, 0, false, maxOutputTokens),
  output: ({ model, maxOutputTokens }) => ({ tokens: maxOutputTokens, rate: catalog[model].longOutputRate }),
  limit: (prepared, tokens) => prepared.withOutput(tokens),
  request: ({ body }, secret) => ({
    url: 'https://api.openai.com/v1/responses',
    method: 'POST',
    headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json' },
    body,
  }),
  read,
  endsWithStopReason: true,
  actual(evidence, { model }) {
    if (!evidence) return null;
    const { inputRate, outputRate, longInputRate, longOutputRate, longContextThreshold } = catalog[model];
    const { input, output } = evidence;
    return input > longContextThreshold ? input * longInputRate + output * longOutputRate
      : input * inputRate + output * outputRate;
  },
  exceedsBound({ input, output }, { model, maxOutputTokens }) {
    return input > catalog[model].maxInputTokens || output > maxOutputTokens;
  },
};

function makePlayer(model, options) {
  if (!Object.hasOwn(catalog, model)) throw new Error(`Unknown OpenAI API model. Allowed models: ${models.join(', ')}.`);
  const conversations = new Map();
  const runner = api.createRunner(adapter, options);
  return {
    id: provider, model, name: catalog[model].name, color: 'blue', api: true, noWeb: true, spent: 0,
    get budgetKey() { return runner.key; },
    budgetStatus: runner.budgetStatus,
    async play({ prompt, resume, code, signal, onMode, onStep, onOutput, onText, onWarning, provenance }) {
      if (code) throw new Error(codeRefusal);
      const session = resume && conversations.has(resume) ? resume : randomUUID();
      const messages = [...(conversations.get(session) ?? []), { role: 'user', content: prompt }];
      const warnings = [];
      let reply;
      try {
        reply = await runner.run({ model, messages, signal, onMode, onStep, onOutput, onWarning: warning => warnings.push(warning) });
      } catch (error) {
        this.spent += (error.cost ?? 0) / scale;
        if (error.cost && !error.settled) {
          error.message += ' ' + usageUnavailable;
          onWarning?.(usageUnavailable);
        }
        error.cost = (error.cost ?? 0) / scale;
        throw error;
      }
      const cost = reply.cost / scale;
      this.spent += cost;
      if (reply.failed) warnings.push(usageUnavailable);
      if (reply.stopReason?.endsWith(':unexpected_tier')) warnings.push(unexpectedTier);
      if (reply.exceededBound) {
        const { maxInputTokens, maxOutputTokens } = catalog[model];
        warnings.push('OpenAI API usage exceeded its reservation ' +
          `(${reply.billedInput} input and ${reply.billedOutput} output tokens billed, ` +
          `${maxInputTokens} input and ${reply.outputLimit ?? maxOutputTokens} output reserved). The budget is now off.`);
      }
      // No stop reason means the stream ended before the reply did.
      if (!reply.stopReason || reply.stopReason.startsWith('response.incomplete')) warnings.push('OpenAI API stopped before finishing its reply.');
      if (!reply.text.trim()) {
        for (const warning of warnings) onWarning?.(warning);
        throw Object.assign(new Error(warnings.join(' ') || 'OpenAI API stopped without returning text.'), { cost });
      }
      conversations.set(session, [...messages, { role: 'assistant', content: reply.text }]);
      if (provenance) provenance.system_prompt = SYSTEM;
      onText?.(reply.text);
      return { text: reply.text.trim(), rawText: reply.text, session, cost,
        ...(!reply.stopReason?.startsWith('response.completed') && { incomplete: true }), ...(warnings.length && { warnings }) };
    },
  };
}

const hasKey = (keyReader, key) => api.hasKey(provider, keyReader, key);
module.exports = { adapter, catalog, codeRefusal, efforts, makePlayer, models, hasKey, reservationFor };
