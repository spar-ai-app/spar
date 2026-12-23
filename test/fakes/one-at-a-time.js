'use strict';

// Runs a line-based server (spar mcp) and sends it one request at a time, waiting for each reply.
// Searches run apart, so requests sent all at once would be answered out of order, and more than
// three searches at once would be refused as busy. Usage: node one-at-a-time.js <command> [args...] < requests
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');

const input = require('node:fs').readFileSync(0, 'utf8').split('\n').filter(Boolean);
const child = spawn(process.argv[2], process.argv.slice(3), { stdio: ['pipe', 'pipe', 'inherit'] });
const send = () => {
  while (input.length) {
    const line = input.shift();
    child.stdin.write(line + '\n');
    if (Object.hasOwn(JSON.parse(line), 'id')) return;
  }
  child.stdin.end();
};
createInterface({ input: child.stdout }).on('line', line => {
  console.log(line);
  if (Object.hasOwn(JSON.parse(line), 'id')) send();
});
child.on('close', code => { process.exitCode = code ?? 1; });
send();
