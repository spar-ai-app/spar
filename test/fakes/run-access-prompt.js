'use strict';

// The test harness uses this stand-in to record the dialog arguments and return a fixture answer.
const fs = require('node:fs');
const path = require('node:path');

const args = process.argv.slice(2);
if (process.env.FAKE_STATE) fs.appendFileSync(path.join(process.env.FAKE_STATE, 'run-access-prompt.log'), JSON.stringify(args) + '\n');
const answer = process.env.FAKE_RUN_ACCESS_ANSWER;
const hold = process.env.FAKE_RUN_ACCESS_HOLD;

function reply() {
  if (answer === 'allow') process.stdout.write('button returned:Allow, gave up:false\n');
  else if (answer === 'timeout') process.stdout.write('button returned:, gave up:true\n');
  else if (answer === 'decline') {
    process.stderr.write('execution error: User canceled. (-128)\n');
    process.exitCode = 1;
  } else {
    process.stderr.write('execution error: No user interaction allowed. (-1713)\n');
    process.exitCode = 1;
  }
}

if (hold) {
  const wait = setInterval(() => {
    if (!fs.existsSync(hold)) return;
    clearInterval(wait);
    reply();
  }, 20);
} else reply();
