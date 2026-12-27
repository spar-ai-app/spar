'use strict';
const assert = require('node:assert/strict');
const { secretRefusal } = require('../../lib/secret-check');
const local = text => text.split('made-up-stored-key').join('[redacted]');
const said = part => secretRefusal('Grok', [{ name: 'a.txt', ...part }], 'choose another player', local);

// 1. Named password line and kind without echoing the value.
const first = said({ text: 'one\ntwo\npassword: "hunter2x"\nfour' });
assert.match(first, /^This was not sent to Grok: a\.txt holds something that looks like a password or key\. Take it out, or choose another player\. Where: a\.txt line 3 \([a-z ]+\)\.$/);
assert.ok(!first.includes('hunter2x'));

// 2. Local saved key hit.
const second = said({ text: 'one\nuse made-up-stored-key here' });
assert.ok(second.endsWith(' Where: a.txt line 2 (a key saved in spar).'));
assert.ok(!second.includes('made-up-stored-key'));

// 3. Multi-line private key block.
const block = ['-----BEGIN ' + 'PRIVATE KEY-----', 'A'.repeat(64), 'B'.repeat(64), '-----END ' + 'PRIVATE KEY-----', 'last'].join('\n');
const third = said({ text: 'one\n' + block });
assert.match(third, /Where: a\.txt lines? \d+[^()]*\([^)]*private key/);
assert.ok(!third.includes('AAAA'));

// 4. More than five hits are summarized.
const seven = Array.from({ length: 7 }, (_, index) => 'password: "hunter2x' + index + '"').join('\n');
const fourth = said({ text: seven });
assert.ok(fourth.endsWith(' and 2 more.'));

// 5. Diff line numbers map back to the diff itself.
const fifth = said({ diff: true, text: ' same\n-old\n+password: "hunter2x"' });
assert.ok(fifth.includes('Where: a.txt line 3 ('));

// 6. Masked part without a text hit keeps the refusal without Where.
assert.equal(
  said({ masked: true, text: 'plain' }),
  'This was not sent to Grok: a.txt holds something that looks like a password or key. Take it out, or choose another player.'
);

// 7. Plain text is not refused.
assert.equal(said({ text: 'plain' }), null);

// 8. A literal [redacted] in the text is skipped.
const eighth = said({ text: 'already [redacted] here\npassword: "hunter2x"' });
assert.ok(eighth.includes('Where: a.txt line 2 ('));
assert.ok(!eighth.includes('line 1'));

// 9. A private key followed by a literal [redacted] keeps the exact line span.
const keyOnly = block.split('\n').slice(0, -1).join('\n');
const ninth = said({ text: 'one\n' + keyOnly + '\n[redacted]' });
assert.ok(ninth.includes('Where: a.txt lines 2 to 5 (private key).'));

// 10. Already masked text points to the lines with [redacted].
const tenth = said({ masked: true, text: 'fine\n[redacted] here' });
assert.ok(tenth.endsWith(' Where: a.txt line 2 (already hidden).'));

// 11. A secret value in formatted JSON points to its line without leaking the value.
const eleventh = said({ text: JSON.stringify({ password: 'hunter2x' }, null, 1) });
assert.ok(eleventh.includes('Where: a.txt line 2 ('));
assert.ok(!eleventh.includes('hunter2x'));

// 12. The same value in an ordinary field is not named.
const twelfth = said({ text: JSON.stringify({ note: 'hunter2x', password: 'hunter2x' }, null, 1) });
assert.ok(twelfth.includes('Where: a.txt line 3 ('));
assert.ok(!twelfth.includes('line 2'));
assert.ok(!twelfth.includes('hunter2x'));

// 13. A masked part with another hit names both lines.
const thirteenth = said({ masked: true, text: '[redacted]\npassword: "hunter2x"' });
assert.ok(thirteenth.includes('line 1 (already hidden)'));
assert.ok(thirteenth.includes('line 2 ('));

// 14. An escaped spelling is found too.
const fourteenth = said({ text: '{\n "password": "hunt' + '\\u0065' + 'r2x"\n}' });
assert.ok(fourteenth.includes('Where: a.txt line 2 ('));

// 15. A secret inside JSON inside JSON gets the line of the outer string.
const fifteenth = said({ text: JSON.stringify({ a: 1, body: JSON.stringify({ password: 'hunter2x' }) }, null, 1) });
assert.ok(fifteenth.includes('Where: a.txt line 3 ('));
assert.ok(!fifteenth.includes('hunter2x'));

// 16. Two kinds on one line are one entry, so five lines fit.
const sixteenth = said({ text: 'password: "hunter2x" made-up-stored-key\npassword: "hunter2x"\npassword: "hunter2x"\npassword: "hunter2x"\npassword: "hunter2x"' });
assert.equal(sixteenth.split('line 1 (').length - 1, 1);
assert.match(sixteenth, /line 1 \([^,()]+, [^()]+\)/);
assert.ok(sixteenth.includes('line 5 ('));
assert.ok(!sixteenth.includes(' more'));
assert.ok(!sixteenth.includes('hunter2x'));
assert.ok(!sixteenth.includes('made-up-stored-key'));
