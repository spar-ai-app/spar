'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const run = require('../../lib/run');
const queue = [];
run.runCli = async (_bin, _args, options) => {
  const r = queue.shift();
  assert.ok(r, 'stub response missing');
  const stdout = r.stdout === '' || r.stdout.endsWith('\n') ? r.stdout : r.stdout + '\n';
  if (options.onData) options.onData(stdout);
  return { code: r.code, stderr: r.stderr, stdout };
};
const { AGENTS } = require('../../lib/agents.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
const line = o => JSON.stringify(o) + '\n';
const play = (resume = 's1') => AGENTS.claude.play({ prompt: 'x', cwd: tmp, web: false, resume });
async function thrown(resp, resume) {
  queue.push(resp);
  try { await play(resume); } catch (e) {
    if (e && e.code === 'ERR_ASSERTION') throw e;
    return e;
  }
  assert.fail('expected throw');
}
async function main() {
  queue.push({
    code: 0, stderr: '',
    stdout: line({ type: 'result', subtype: 'success', is_error: false, result: 'Hello', session_id: 's1' }),
  });
  const ok = await play();
  assert.equal(ok.text, 'Hello');
  assert.equal(ok.session, 's1');

  const boom = await thrown({
    code: 1, stderr: 'boom',
    stdout: line({ type: 'result', subtype: 'success', is_error: false, result: 'Done', session_id: 's1' }),
  });
  assert.ok(!boom.lostSession);

  const gone = await thrown({
    code: 0, stderr: '',
    stdout: line({
      type: 'result', subtype: 'error_during_execution', is_error: true,
      errors: ['No conversation found with the provided ID'], session_id: 's1',
    }),
  });
  assert.equal(gone.lostSession, true);

  const generic = await thrown({
    code: 1, stderr: 'tool failed',
    stdout: line({ type: 'assistant', session_id: 's1', message: { content: [{ type: 'text', text: 'partial' }] } })
      + line({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['tool failed'], session_id: 's1' }),
  });
  assert.ok(!generic.lostSession);

  const exportNotFound = await thrown({
    code: 1, stderr: 'Error: conversation export file not found', stdout: '',
  });
  assert.ok(!exportNotFound.lostSession);

  const quotedGone = await thrown({
    stderr: 'Conversation "3f2a91c4-1b2c-4d5e-8f90-a1b2c3d4e5f6" was not found',
    stdout: '',
    code: 1
  }, '3f2a91c4-1b2c-4d5e-8f90-a1b2c3d4e5f6');
  assert.equal(quotedGone.lostSession, true);
  const conversationGone = await thrown({
    code: 1, stderr: 'Conversation 3f2a91c4-1b2c-4d5e-8f90-a1b2c3d4e5f6 not found', stdout: '',
  }, '3f2a91c4-1b2c-4d5e-8f90-a1b2c3d4e5f6');
  assert.equal(conversationGone.lostSession, true);

  const exportNameNotFound = await thrown({
    code: 1, stderr: 'Error: conversation export-2025 not found', stdout: '',
  });
  assert.ok(!exportNameNotFound.lostSession);

  const exportFileNotFound = await thrown({
    code: 1, stderr: 'Error: no conversation found in export file', stdout: '',
  });
  assert.ok(!exportFileNotFound.lostSession);

  const otherChatGone = await thrown({
    code: 1, stderr: 'Conversation 3f2a91c4-1b2c-4d5e-8f90-a1b2c3d4e5f6 not found', stdout: '',
  }, 's1');
  assert.ok(!otherChatGone.lostSession);

  const sessionIdGone = await thrown({
    code: 1, stderr: 'No conversation found with session ID: 3f2a91c4-1b2c-4d5e-8f90-a1b2c3d4e5f6', stdout: '',
  }, '3f2a91c4-1b2c-4d5e-8f90-a1b2c3d4e5f6');
  assert.equal(sessionIdGone.lostSession, true);
  const otherSessionId = await thrown({
    code: 1, stderr: 'No conversation found with session ID: 3f2a91c4-1b2c-4d5e-8f90-a1b2c3d4e5f6', stdout: '',
  }, 's1');
  assert.ok(!otherSessionId.lostSession);
  const noSpecificSessionId = await thrown({
    code: 1, stderr: 'No conversation found to continue', stdout: '',
  }, 's1');
  assert.ok(!noSpecificSessionId.lostSession);
}
main();
