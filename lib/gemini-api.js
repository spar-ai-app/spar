'use strict';

const { randomUUID } = require('node:crypto');
const { SYSTEM } = require('./openrouter');
const { scale } = require('./anthropic-budget');
const api = require('./api-player');

const provider = 'gemini';
const label = 'Gemini API';
const catalog = Object.freeze({
  'gemini-2.5-flash-lite': Object.freeze({
    name: 'Gemini 2.5 Flash-Lite', maxInputTokens: 1048576, maxOutputTokens: 65536, thinkingBudget: 0,
    // Nanodollars per token at the Standard paid tier.
    inputRate: 100, outputRate: 400,
  }),
});
const models = Object.keys(catalog);
const efforts = [];
const codeRefusal = 'Gemini API players can only play chat matches.';
const usageUnavailable = 'Gemini API cost reserved, final usage unavailable.';

// The input is always reserved at the model's maximum, with or without a prompt.
function reservationFor(model, _input, _web, maxOutputTokens = catalog[model].maxOutputTokens) {
  const { maxInputTokens, thinkingBudget, inputRate, outputRate } = catalog[model];
  return Math.ceil(maxInputTokens * inputRate + (maxOutputTokens + thinkingBudget) * outputRate);
}

const count = value => Number.isSafeInteger(value) && value >= 0;

function usageEvidence(usage) {
  if (!usage || !count(usage.promptTokenCount) || !count(usage.candidatesTokenCount)) return null;
  const { promptTokenCount: input, candidatesTokenCount: candidates, totalTokenCount: total } = usage;
  // Zero thinking can be omitted in the JSON response. Require the total to confirm that omission.
  const thoughts = Object.hasOwn(usage, 'thoughtsTokenCount') ? usage.thoughtsTokenCount
    : total === input + candidates ? 0 : null;
  const output = candidates + thoughts;
  if (!count(thoughts) || !count(output) ||
      (Object.hasOwn(usage, 'totalTokenCount') && (!count(total) || total !== input + output))) return null;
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
          if (!event || typeof event !== 'object' || Array.isArray(event) || event.error) {
            throw new Error('Invalid stream event');
          }
          const candidate = event.candidates?.[0];
          if (typeof candidate?.finishReason === 'string' && candidate.finishReason) stopReason = candidate.finishReason;
          // Replace evidence each event so missing final usage cannot reuse an older count.
          evidence = stopReason ? usageEvidence(event.usageMetadata) : null;
          for (const part of candidate?.content?.parts ?? []) {
            if (!part?.thought && typeof part?.text === 'string') text += part.text;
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
  catalog: { models: catalog, priceRevision: '2026-12-13 ai.google.dev pricing',
    capabilities: { web: false, code: false, efforts } },
  prepare({ model, messages }) {
    const { thinkingBudget } = catalog[model];
    // Omitting serviceTier selects the Standard tier.
    const withOutput = maxOutputTokens => ({ model, maxOutputTokens, withOutput, body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM }] },
      contents: messages.map(({ role, content }) => ({
        role: role === 'assistant' ? 'model' : 'user',
        parts: [{ text: content }],
      })),
      generationConfig: { candidateCount: 1, maxOutputTokens, thinkingConfig: { thinkingBudget } },
    }) });
    return withOutput(catalog[model].maxOutputTokens);
  },
  bound: ({ model, maxOutputTokens }) => reservationFor(model, 0, false, maxOutputTokens),
  output: ({ model, maxOutputTokens }) => ({ tokens: maxOutputTokens, rate: catalog[model].outputRate }),
  limit: (prepared, tokens) => prepared.withOutput(tokens),
  request: ({ model, body }, secret) => ({
    url: `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`,
    method: 'POST',
    headers: { 'x-goog-api-key': secret, 'content-type': 'application/json' },
    body,
  }),
  read,
  endsWithStopReason: true,
  actual(evidence, { model }) {
    if (!evidence) return null;
    const { inputRate, outputRate } = catalog[model];
    return evidence.input * inputRate + evidence.output * outputRate;
  },
  exceedsBound({ output }, { model, maxOutputTokens }) {
    return output > maxOutputTokens + catalog[model].thinkingBudget;
  },
};

function makePlayer(model, options) {
  if (!Object.hasOwn(catalog, model)) throw new Error(`Unknown Gemini API model. Allowed models: ${models.join(', ')}.`);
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
      if (reply.exceededBound) {
        const { maxOutputTokens, thinkingBudget } = catalog[model];
        const ceiling = (reply.outputLimit ?? maxOutputTokens) + thinkingBudget;
        const detail = reply.billedOutput > ceiling ? ` (${reply.billedOutput} billed output tokens, ${ceiling} reserved)` : '';
        warnings.push(`Gemini API usage exceeded its reservation${detail}. The budget is now off.`);
      }
      // No stop reason means the stream ended before the reply did.
      if (reply.stopReason !== 'STOP') warnings.push('Gemini API stopped before finishing its reply.');
      if (!reply.text.trim()) {
        for (const warning of warnings) onWarning?.(warning);
        throw Object.assign(new Error(warnings.join(' ') || 'Gemini API stopped without returning text.'), { cost });
      }
      conversations.set(session, [...messages, { role: 'assistant', content: reply.text }]);
      if (provenance) provenance.system_prompt = SYSTEM;
      onText?.(reply.text);
      return { text: reply.text.trim(), rawText: reply.text, session, cost,
        ...(reply.stopReason !== 'STOP' && { incomplete: true }), ...(warnings.length && { warnings }) };
    },
  };
}

const hasKey = (keyReader, key) => api.hasKey(provider, keyReader, key);
module.exports = { adapter, catalog, codeRefusal, efforts, makePlayer, models, hasKey, reservationFor };
