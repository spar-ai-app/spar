'use strict';
// Waits before the first turn: say what spar waits for, and never wait for input forever.
const limits = { notice: 3000, input: 30 * 60_000 };

function watchStart(say) {
  let label = 'starting', since = Date.now(), told;
  const timer = setInterval(() => {
    if (told === label || Date.now() - since < limits.notice) return;
    told = label;
    since = Date.now();
    say(`Still getting ready: ${label}.`);
  }, 100);
  timer.unref();
  return {
    // said: the caller has already printed a line about this step.
    step(next, said = false) { label = next; if (said) told = next; },
    stop() { clearInterval(timer); },
  };
}

function readInput(stream) {
  return new Promise((resolve, reject) => {
    let text = '', timer;
    const idle = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        stream.destroy(); // an open pipe would keep spar running
        reject(Object.assign(new Error(`Standard input stayed open for ${Math.round(limits.input / 60_000)} minutes without new data. ` +
          `spar was started by process ${process.ppid}. Nothing was sent. If you pipe nothing in, start spar with an empty input, such as < /dev/null.`),
        { code: 'INPUT_TIMEOUT' }));
      }, limits.input);
    };
    stream.setEncoding('utf8');
    stream.on('data', data => { text += data; idle(); });
    stream.on('end', () => { clearTimeout(timer); resolve(text); });
    stream.on('error', error => {
      clearTimeout(timer);
      reject(Object.assign(new Error(`spar could not read standard input (${error.code ?? error.message}). Nothing was sent.`), { code: 'INPUT_ERROR' }));
    });
    idle();
  });
}

module.exports = { limits, watchStart, readInput };
