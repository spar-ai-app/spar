'use strict';
// Text from a model, tool or file must not forge or hide terminal output.

// Removes C0 (except tab and newline), DEL, C1 and bidi controls.
const controls = value => String(value ?? '').replace(/\r\n/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
// The same for text that is measured or cut: a tab becomes a space.
const clean = (value, { keepTabs = false } = {}) => keepTabs ? controls(value) : controls(value).replace(/\t/g, ' ');

// JSON.stringify leaves DEL, C1 and bidi controls as they are. Escaping them keeps the same value.
const json = (value, space) => JSON.stringify(value, null, space)
  ?.replace(/[\x7f-\x9f؜‎‏‪-‮⁦-⁩]/g, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));

// For a file name on a terminal: signs that cannot be shown are written as their number.
// The two joiners stay, because emoji and some scripts need them.
const visible = value => String(value ?? '').replace(/(?![\u{200c}\u{200d}])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
  ch => '\\u{' + ch.codePointAt(0).toString(16) + '}');

module.exports = { clean, controls, json, visible };
