'use strict';

const path = require('node:path');
const { applePrompt, promptText } = require('../../lib/hub/run-access');

function runAccessPrompt(label, reason, stops) {
  if (process.env.SPAR_TEST_RUN_ACCESS_PROMPT !== '1') return null;
  return () => applePrompt(promptText(label, reason), stops,
    process.execPath, [path.join(__dirname, 'run-access-prompt.js')]);
}

if (require.main === module) {
  require('../../lib/hub/mcp').runMcp(process.argv.slice(2), { runAccessPrompt }).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { runAccessPrompt };
