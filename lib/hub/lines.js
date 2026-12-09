'use strict';

// MCP stdio messages end at "\n". Node's readline also ends a line at U+2028 and U+2029, which
// JSON.stringify writes raw, so a message holding one was cut in two. These helpers split bytes on
// "\n" only, drop a trailing "\r", and decode each line as UTF-8 once it is whole.

// Calls onLine for each line and onEnd once when the stream ends or fails. Returns a function that
// stops reading.
function splitLines(stream, onLine, onEnd) {
  let parts = [];
  let finished = false;
  const emit = buffer => {
    const line = buffer.toString('utf8');
    onLine(line.endsWith('\r') ? line.slice(0, -1) : line);
  };
  const onData = chunk => {
    if (typeof chunk === 'string') chunk = Buffer.from(chunk, 'utf8');
    let start = 0;
    let index;
    while (!finished && (index = chunk.indexOf(10, start)) !== -1) {
      parts.push(chunk.subarray(start, index));
      const whole = Buffer.concat(parts);
      parts = [];
      start = index + 1;
      emit(whole);
    }
    if (!finished && start < chunk.length) parts.push(chunk.subarray(start));
  };
  const finish = () => {
    if (finished) return;
    if (parts.length) emit(Buffer.concat(parts));
    parts = [];
    finished = true;
    detach();
    onEnd?.();
  };
  const detach = () => {
    stream.off('data', onData);
    stream.off('end', finish);
    stream.off('error', finish);
  };
  stream.on('data', onData);
  stream.once('end', finish);
  stream.once('error', finish);
  return () => {
    if (finished) return;
    finished = true;
    parts = [];
    detach();
    stream.pause();
  };
}

// The same as an async iterable with close(), for a for await loop. It pauses the stream while
// lines wait to be handled.
function readLines(stream, { highWater = 16, onEnd } = {}) {
  const queue = [];
  let ended = false;
  let waiting;
  const wake = () => {
    const resolve = waiting;
    waiting = undefined;
    resolve?.();
  };
  // onEnd runs once the stream has ended and every line read before the end was taken, so requests
  // sent just before the other side closed are still handled as before.
  let endNoted = false;
  const noteEnd = () => {
    if (endNoted || queue.length) return;
    endNoted = true;
    onEnd?.();
  };
  const stop = splitLines(stream, line => {
    queue.push(line);
    if (queue.length >= highWater) stream.pause();
    wake();
  }, () => { ended = true; noteEnd(); wake(); });
  return {
    close() {
      stop();
      ended = true;
      queue.length = 0;
      wake();
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        if (queue.length) {
          const line = queue.shift();
          if (!ended && queue.length < highWater && stream.isPaused()) stream.resume();
          yield line;
          continue;
        }
        if (ended) {
          noteEnd();
          return;
        }
        await new Promise(resolve => { waiting = resolve; });
      }
    },
  };
}

module.exports = { splitLines, readLines };
