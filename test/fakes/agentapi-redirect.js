'use strict';
// The old redirect layout (agy's launcher was a symlink into the turn's scratch folder), for testing
// launcher recovery. spar no longer makes this layout. A turn before it could leave one behind.
const fs = require('node:fs');
const path = require('node:path');
const { inspectAgentapi, restoreAgentapi } = require('../../lib/agents');

function redirectAgentapi(launcher, tmpdir) {
  const target = path.join(fs.realpathSync(tmpdir), 'agentapi');
  fs.mkdirSync(path.dirname(launcher.file), { recursive: true, mode: 0o755 });
  fs.rmSync(launcher.file, { force: true });
  fs.symlinkSync(target, launcher.file);
  return { ...launcher, target };
}

// Restore after a redirect: a valid launcher the turn wrote at the target counts as one the turn left.
function restoreRedirect({ file, had, identity, target }, agy) {
  const wroteValid = !had && fs.lstatSync(target, { throwIfNoEntry: false })?.isFile() && inspectAgentapi(target, agy).ok;
  return restoreAgentapi({ file, had: had || wroteValid, identity }, agy);
}

module.exports = { redirectAgentapi, restoreRedirect };
