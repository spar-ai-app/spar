'use strict';
// The answer of a player that plays alone (spar --solo). It is only ever appended to, so what was
// written out is exactly the text that is saved.

// Line breaks and tabs stay. Each character is judged alone, so a cut anywhere gives the same result.
const plain = text => String(text ?? '').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
const packed = text => text.replace(/\s+/g, '');

// write: called with each new piece. Leave it out to collect the answer without printing it.
function soloAnswer(write) {
  let all = '';
  let part = ''; // what is out from the message the player is writing now
  let open = false; // whether text of this message is out
  const add = text => {
    if (!text) return;
    all += text;
    write?.(text);
  };
  // The first text of a message. It follows earlier messages as a new paragraph.
  const next = text => {
    add((all ? '\n\n' : '') + text);
    part = text;
    open = true;
  };
  return {
    text: () => all,
    // The player ended a message, for example to use a tool. Text after it is new, even when it repeats.
    boundary() { open = false; },
    // current: everything the player has written so far in this message.
    push(current) {
      // Hold back spaces at the end and half of a two-part character until more text comes.
      const ready = plain(current).trimStart().replace(/[\s\uD800-\uDBFF]+$/, '');
      if (!ready || (open && part.startsWith(ready))) return;
      if (!open || !ready.startsWith(part)) return next(ready);
      add(ready.slice(part.length));
      part = ready;
    },
    // The finished reply. Only what is not out yet is added. Returns the whole answer.
    finish(reply) {
      const final = plain(reply).trim();
      if (!final) return all;
      if (!open) {
        next(final);
        return all;
      }
      const out = packed(part);
      const whole = packed(final);
      if (whole.startsWith(out)) {
        let at = 0;
        for (let seen = 0; seen < out.length; at++) if (/\S/.test(final[at])) seen++;
        add(final.slice(at));
        part = final;
      } else if (!out.endsWith(whole)) next(final); // a CLI may report only the last block of this message
      return all;
    },
  };
}

module.exports = { soloAnswer };
