'use strict';

const textChat = require('./schemas/spar-text-chat-1.json');
const { isDeepStrictEqual } = require('node:util');
const KNOWN_CLASSES = Object.freeze(['language', 'perception', 'world_prediction', 'simulation', 'action_policy', 'embedding', 'speech']);
const namespaced = /^[a-z][a-z0-9_.-]*:[a-z][a-z0-9_]*$/;
const prefix = 'model-class:';
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const string = value => typeof value === 'string' && value.length > 0;
const count = value => Number.isSafeInteger(value) && value >= 0;

function fail(code, message) {
  throw Object.assign(new Error(code + ': ' + message), { code, expose: true });
}

function classCommand([group, action, name, ...rest]) {
  if (group !== 'classes' || rest.length || !(action === 'list' && name === undefined ||
      ['allow', 'disallow'].includes(action) && namespaced.test(name))) {
    fail('unknown_model_class', 'Use spar models classes list, allow <namespace:name> or disallow <namespace:name>.');
  }
  const db = require('./hub/store').openHub();
  try {
    require('./hub/runs').initialize(db);
    if (action === 'list') {
      for (const { key } of db.prepare('SELECT key FROM connector_run_settings WHERE key GLOB ? ORDER BY key').all(prefix + '*')) {
        console.log(key.slice(prefix.length));
      }
    } else {
      const sql = action === 'allow' ? 'INSERT OR IGNORE INTO connector_run_settings VALUES (?)'
        : 'DELETE FROM connector_run_settings WHERE key = ?';
      db.prepare(sql).run(prefix + name);
      console.log(name + (action === 'allow' ? ' allowed.' : ' disallowed.'));
    }
  } finally { db.close(); }
  return 0;
}

function allowed(name, db) {
  if (!string(name) || !namespaced.test(name)) return false;
  const lookup = hub => Boolean(hub.prepare('SELECT 1 FROM connector_run_settings WHERE key = ?').get(prefix + name));
  if (db) return lookup(db);
  let hub;
  try {
    hub = require('./hub/store').openHubReadOnly();
    return lookup(hub);
  } catch { return false; }
  finally { hub?.close(); }
}

function checkClasses(classes, db) {
  if (!Array.isArray(classes) || !classes.length || classes.length > 8 ||
      !classes.every(name => KNOWN_CLASSES.includes(name) || allowed(name, db))) {
    fail('unknown_model_class', 'Choose up to eight known or locally allowed model classes.');
  }
}

function schemaRef() {
  return { id: textChat.$id, version: 1, handles: false,
    input_media: textChat.properties.input.anyOf.map(item => item.contentMediaType),
    output_media: [textChat.properties.output.contentMediaType] };
}

function textCapabilities() {
  return { model_class: ['language'], io_schema_ref: schemaRef(), stateful: false };
}

function descriptorFor(player) {
  const base = player.split(/[:@]/, 1)[0];
  const cli = /^(claude|codex)(@[a-z0-9-]+)?$|^gemini$/.test(player);
  const router = /^openrouter:[^\s,]+\/[^\s,]+$/.test(player);
  if (!cli && !router && !/^(anthropic|openai|gemini)(:[^\s,@]+)?(@[a-z0-9][a-z0-9-]{0,30})?$/.test(player)) {
    fail('no_eligible_player', 'There is no eligible player.');
  }
  const destination = ({ claude: 'anthropic', codex: 'openai', gemini: 'google' })[base] ?? base;
  return { version: 1, player, provider: cli ? base + '-cli' : base, node: 'cloud:' + destination,
    provider_kind: cli ? 'subscription_cli' : router ? 'router' : 'api_key',
    ...textCapabilities(),
    units: cli ? ['requests', 'seconds'] : ['tokens', 'requests', 'seconds', 'usd'],
    // A CLI's usd is bounded only after per-call checks (subscription sign-in, keys stripped, no overage) and
    // OpenRouter's only on a pinned provider, so neither promises a usd bound up front.
    hard_bounds: { tokens: !cli, seconds: true, requests: true, usd: !cli && !router, frames: false } };
}

function validateDescriptor(d, db) {
  if (d?.version !== 1 || !isDeepStrictEqual(d.io_schema_ref, schemaRef())) {
    fail('unknown_io_schema', 'Use the bundled spar:text-chat version 1 schema.');
  }
  checkClasses(d.model_class, db);
  const units = ['tokens', 'requests', 'seconds', 'usd', 'frames'];
  if (![d.player, d.provider, d.node].every(string) || !['subscription_cli', 'api_key', 'router'].includes(d.provider_kind) ||
      typeof d.stateful !== 'boolean' || !Array.isArray(d.units) || !d.units.every(unit => units.includes(unit)) ||
      !object(d.hard_bounds) || !units.every(unit => typeof d.hard_bounds[unit] === 'boolean')) {
    fail('invalid_descriptor', 'Check the player, provider, node, state and unit bounds.');
  }
  return d;
}

const version = { type: 'integer', minimum: 1, maximum: 1 };
const text = { type: 'string', minLength: 1 };
const integer = { type: 'integer', minimum: 0 };
const handle = { type: 'object', additionalProperties: false, required: ['version', 'ref', 'media_type', 'bytes'],
  properties: { version, ref: { ...text, pattern: '^sha256:[a-f0-9]{64}$' }, media_type: text, bytes: integer,
    shape: { type: 'array', items: integer }, dtype: text, units: text, frame: text } };
const modelArgs = {
  model_class: { type: 'array', items: text, maxItems: 8, minItems: 1 },
  inputs: { type: 'array', items: handle, maxItems: 16 },
  session: { type: 'object', additionalProperties: false, required: ['version', 'handle'],
    properties: { version, handle: { ...text, maxLength: 256 } } }
};

function validHandle(h) {
  return object(h) && Object.keys(h).every(key => Object.hasOwn(handle.properties, key)) &&
    h.version === 1 && string(h.ref) && /^sha256:[a-f0-9]{64}$/.test(h.ref) &&
    string(h.media_type) && /^[^\s/]+\/[^\s/]+$/.test(h.media_type) && count(h.bytes) &&
    (h.shape === undefined || Array.isArray(h.shape) && h.shape.every(count)) &&
    ['dtype', 'units', 'frame'].every(key => h[key] === undefined || string(h[key]));
}

function validateHandle(h) {
  if (!validHandle(h)) fail('invalid_handle', 'Use a version 1 SHA-256 handle.');
  return h;
}

function modelFields(args) {
  return Object.fromEntries(Object.keys(modelArgs).filter(key => args[key] !== undefined).map(key => [key, args[key]]));
}

function validateRequest(request, descriptor, db) {
  validateDescriptor(descriptor, db);
  checkRequest(request, descriptor, db);
}

// Shared by all current players, including an automatic roster before selection.
function validateTextRequest(request, db) {
  checkRequest(request, textCapabilities(), db);
}

function checkRequest({ model_class = ['language'], inputs = [], session }, descriptor, db) {
  checkClasses(model_class, db);
  if (!Array.isArray(inputs) || inputs.length > 16 || !inputs.every(validHandle)) {
    fail('inline_payload', 'Use at most 16 valid handles in inputs.');
  }
  if (session !== undefined && (!object(session) || session.version !== 1 || !string(session.handle) ||
      session.handle.length > 256 || Object.keys(session).length !== 2)) {
    fail('invalid_handle', 'Use a version 1 session handle of up to 256 characters.');
  }
  if (!model_class.every(name => descriptor.model_class.includes(name))) {
    fail('no_eligible_player', 'There is no eligible player for the requested model classes.');
  }
  const schema = descriptor.io_schema_ref;
  if (inputs.some(input => !schema.handles || !schema.input_media.includes(input.media_type))) {
    fail('media_not_accepted', 'This player takes text only.');
  }
  if (session !== undefined && !descriptor.stateful) fail('not_stateful', 'This player does not accept sessions.');
}

module.exports = { KNOWN_CLASSES, descriptorFor, validateDescriptor, validateHandle, validateRequest, validateTextRequest, classCommand, modelArgs, modelFields };
