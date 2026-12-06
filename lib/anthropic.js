'use strict';
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { randomUUID } = require('crypto');
const { SYSTEM } = require('./openrouter');
const budget = require('./anthropic-budget');

const prices = { 'claude-haiku-5-5': [[100, 500], [500, 2500]] };
const models = Object.keys(prices);
const isAnthropic = id => typeof id === 'string' && id.startsWith('anthropic:');
const codeRefusal = 'Claude API players can only play chat matches.';
const connectorRefusal = 'Claude API players are unavailable for hub connector runs.';
const maxTokens = 2048;

function readKey() {
  if (process.platform === 'darwin') {
    const result = spawnSync('/usr/bin/security', ['find-generic-password', '-s', 'spar-anthropic-api', '-w'],
      { shell: false, env: {}, encoding: 'utf8', timeout: 5000 });
    if (result.status !== 0) throw new Error('Keychain lookup failed.');
    return result.stdout;
  }
  return budget.readPrivate(path.join(os.homedir(), '.spar', 'anthropic-api-key'));
}

function endpoint() {
  const base = process.env.SPAR_TEST_ANTHROPIC_BASE_URL;
  if (base === undefined) return 'https://api.anthropic.com/v1/messages';
  if (!/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?\/?$/.test(base)) {
    throw new Error('Claude API test endpoint must use HTTP on localhost or 127.0.0.1.');
  }
  return base.replace(/\/$/, '') + '/v1/messages';
}

function rate(model, tokens) {
  return prices[model][tokens > 100000 ? 1 : 0];
}

function usageCost(model, usage) {
  const { input_tokens: input, output_tokens: output, cache_read_input_tokens: reads = 0,
    cache_creation_input_tokens: writes = 0 } = usage;
  if (![input, output, reads, writes].every(n => Number.isSafeInteger(n) && n >= 0)) return null;
  const total = input + reads + writes;
  const [inRate, outRate] = rate(model, total);
  const cost = (input + reads / 10 + writes * 1.25) * inRate + output * outRate;
  return Number.isSafeInteger(Math.round(cost)) ? { input: total, output, cost: Math.round(cost) } : null;
}

async function readReply(response, model, settle) {
  let text = '', buffer = '', usage = {}, started = false, complete = false, finalUsage = false;
  const decoder = new TextDecoder();
  function read(line) {
    if (!line.startsWith('data:')) return;
    const event = JSON.parse(line.slice(5));
    if (event.type === 'error') throw new Error('stream error');
    if (event.type === 'message_start') {
      started = true;
      usage = event.message?.usage || {};
    }
    if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta' &&
        typeof event.delta.text === 'string') text += event.delta.text;
    if (event.type === 'message_delta' && event.usage) {
      Object.assign(usage, event.usage);
      finalUsage = started && Object.hasOwn(event.usage, 'output_tokens');
      const actual = finalUsage && usageCost(model, usage);
      if (actual) settle(actual);
    }
    if (event.type === 'message_stop') complete = true;
  }
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      read(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
    }
  }
  read(buffer + decoder.decode());
  if (!complete || !finalUsage || !usageCost(model, usage) || !text.trim()) throw new Error('incomplete reply');
  return text;
}

function makePlayer(model, { keyReader = readKey } = {}) {
  if (!Object.hasOwn(prices, model)) throw new Error(`Unknown Claude API model. Allowed models: ${models.join(', ')}.`);
  const conversations = new Map();
  return {
    id: 'anthropic', model, name: 'Claude Haiku 5.5', color: 'purple', api: true, spent: 0,
    async play({ prompt, resume, onStep, onText, code, connector, connectorRoute, provenance, signal }) {
      if (code) throw new Error(codeRefusal);
      if (connector || connectorRoute) throw new Error(connectorRefusal);
      const url = endpoint();
      const session = resume && conversations.has(resume) ? resume : randomUUID();
      const messages = [...(conversations.get(session) || []), { role: 'user', content: prompt }];
      const input = Math.ceil((SYSTEM.length + messages.reduce((sum, msg) => sum + msg.content.length, 0)) / 3);
      const [inRate, outRate] = rate(model, input);
      const body = JSON.stringify({ model, system: SYSTEM, messages, stream: true, max_tokens: maxTokens, output_config: { effort: 'low' } });
      const reservation = input * inRate + maxTokens * outRate;
      let charged = 0;
      const result = await budget.charge(model, reservation, () => {
        let key;
        try {
          key = keyReader().trim();
          if (!/^[!-~]+$/.test(key)) throw new Error('invalid key');
        } catch {
          throw new Error('Claude API key unavailable. Check the spar-anthropic-api Keychain item or ~/.spar/anthropic-api-key (0600).');
        }
        onStep?.('thinking');
        return async (until, settle) => {
          if (Date.now() >= Date.parse(until)) {
            settle({ cost: 0, unsent: true });
            throw new Error('Claude API budget has expired.');
          }
          charged = reservation;
          let response;
          try {
            response = await fetch(url, {
              method: 'POST', redirect: 'error', signal: signal || AbortSignal.timeout(120000),
              headers: { 'x-api-key': key, 'anthropic-version': '2026-10-21', 'content-type': 'application/json' },
              body,
            });
          } catch { throw new Error('Claude API request failed.'); }
          if (!response.ok) {
            await response.body?.cancel().catch(() => {});
            throw new Error(`Claude API request failed (HTTP ${response.status}).`);
          }
          try {
            const reply = await readReply(response, model, actual => {
              charged = actual.cost;
              settle(actual);
            });
            // Buffer until the credential can be removed even if it spans stream chunks.
            return reply.split(key).join('[redacted]');
          } catch { throw new Error('Claude API stopped before returning a complete reply.'); }
        };
      }).finally(() => { this.spent += charged / budget.scale; });
      messages.push({ role: 'assistant', content: result });
      conversations.set(session, messages);
      if (provenance) provenance.system_prompt = SYSTEM;
      onText?.(result);
      return { text: result.trim(), rawText: result, session, cost: charged / budget.scale };
    },
  };
}

module.exports = { codeRefusal, connectorRefusal, isAnthropic, makePlayer, models };
