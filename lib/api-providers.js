'use strict';

const budget = require('./anthropic-budget');
const secrets = require('./api-key-store');

const providers = Object.freeze({
  anthropic: Object.freeze({
    label: 'Claude API',
    keyName: 'Anthropic',
    shellCredentials: /^ANTHROPIC_(?:API_KEY|AUTH_TOKEN)$/i,
    legacy: {
      ref: secrets.legacyRef, exists: secrets.legacyExists, present: secrets.legacyPresent, paths: budget.legacyPaths,
    },
    get player() { return require('./anthropic'); },
  }),
  gemini: Object.freeze({
    label: 'Gemini API',
    keyName: 'Gemini API',
    shellCredentials: /^(?:GEMINI|GOOGLE)_API_KEY$/i,
    get player() { return require('./gemini-api'); },
  }),
  openai: Object.freeze({
    label: 'OpenAI API',
    keyName: 'OpenAI API',
    shellCredentials: /^(?:OPENAI|CODEX)_API_KEY$/i,
    get player() { return require('./openai-api'); },
  }),
  local: Object.freeze({
    label: 'Local', billing: 'local',
    get player() { return require('./local-player'); },
  }),
});
const providerIds = Object.freeze(Object.keys(providers));
const budgetProviderIds = Object.freeze(providerIds.filter(id => providers[id].billing !== 'local'));
function getProvider(id) {
  return Object.hasOwn(providers, id) ? providers[id] : undefined;
}

module.exports = { getProvider, providerIds, budgetProviderIds };
