'use strict';

const crypto = require('node:crypto');
const { redactCredentials } = require('./redact');

const SCHEMA = 'spar.handoff/1';
const TYPES = ['ready', 'proposal', 'accepted', 'blocked', 'evidence', 'completed'];
const FIELDS = ['schema', 'scope', 'id', 'from', 'to', 'type', 'correlation', 'reply_to', 'sequence', 'contract', 'revision', 'ref', 'result', 'next', 'at'];
const FORBIDDEN = /[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}\p{Cs}\u200B\u2060-\u2064\uFEFF\u{E0000}-\u{E007F}]/u;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const AT_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,9})?Z$/;

function fail(text, code) {
  throw Object.assign(new Error(text), { code });
}

function invalid(text) {
  fail(text, 'mailbox_invalid');
}

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function text(field, value, max) {
  if (typeof value !== 'string') invalid(field + ' must be a string');
  const length = [...value].length;
  if (length < 1 || length > max) invalid(field + ' must be 1 to ' + max + ' characters');
  if (FORBIDDEN.test(value)) invalid(field + ' must not contain control or format characters');
  let redacted;
  try {
    redacted = redactCredentials({ text: value }).text;
  } catch {
    invalid(field + ' could not be checked for credentials');
  }
  if (redacted !== value) invalid(field + ' must not contain a credential');
  return value;
}

function name(field, value) {
  if (typeof value !== 'string' || !NAME_RE.test(value)) {
    invalid(field + ' must be a name of 1 to 64 allowed characters');
  }
  let redacted;
  try {
    redacted = redactCredentials({ text: value }).text;
  } catch {
    invalid(field + ' could not be checked for credentials');
  }
  if (redacted !== value) invalid(field + ' must not contain a credential');
  return value;
}

function optionalText(field, value, max) {
  if (value === undefined || value === null) return null;
  return text(field, value, max);
}

function check(input) {
  if (!isPlainObject(input)) invalid('input must be a plain object');
  for (const field of Object.keys(input)) {
    if (!FIELDS.includes(field)) invalid('envelope has a field that is not allowed');
  }
  if (input.schema !== SCHEMA) invalid('schema must equal ' + SCHEMA);
  const scope = name('scope', input.scope);
  const from = name('from', input.from);
  const to = name('to', input.to);
  const id = text('id', input.id, 128);
  if (!TYPES.includes(input.type)) invalid('type must be one of TYPES');
  const type = input.type;
  if (input.sequence !== undefined && input.sequence !== null) {
    invalid('sequence must be absent or null');
  }
  if (input.at === undefined || input.at === null) invalid('at must be a UTC ISO time string');
  if (typeof input.at !== 'string' || !AT_RE.test(input.at)) {
    invalid('at must be a UTC ISO time string');
  }
  if (Number.isNaN(Date.parse(input.at))) invalid('at must be a valid date and time');
  const out = {
    schema: input.schema,
    scope,
    id,
    from,
    to,
    type,
    correlation: optionalText('correlation', input.correlation, 200),
    reply_to: optionalText('reply_to', input.reply_to, 200),
    contract: optionalText('contract', input.contract, 200),
    revision: optionalText('revision', input.revision, 200),
    ref: optionalText('ref', input.ref, 200),
    result: optionalText('result', input.result, 2000),
    next: optionalText('next', input.next, 2000),
    at: input.at
  };
  if (Buffer.byteLength(JSON.stringify(out), 'utf8') > 8192) {
    invalid('envelope must be at most 8192 bytes');
  }
  return out;
}

function digest(envelope) {
  return crypto.createHash('sha256').update(JSON.stringify(check(envelope))).digest('hex');
}

module.exports = { SCHEMA, TYPES, check, digest, text, name };
