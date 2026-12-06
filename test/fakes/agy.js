'use strict';
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const state = process.env.FAKE_STATE;
const value = flag => args[args.indexOf(flag) + 1];
const emit = event => console.log(JSON.stringify(event));

if (args.includes('--version')) { console.log('1.5.23'); process.exit(0); }
fs.appendFileSync(path.join(state, 'keys-agy'), JSON.stringify(Object.keys(process.env)) + '\n');
if (args[0] === 'usage') {
  if (process.env.FAKE_SIGNED_OUT === 'agy') { console.error('authentication required'); process.exit(1); }
  emit({ models: [] });
  process.exit(0);
}

if (args[0] === '-p') {
  if (process.env.FAKE_AGY_REFRESH === '1') {
    const link = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    fs.unlinkSync(link);
    fs.writeFileSync(link, 'synthetic refreshed token', { mode: 0o600 });
  }
  emit({ event: 'step_update', step_update: {
    step_index: 0, state: 'ACTIVE', step_type: 'tool', tool_name: 'search_web'
  } });
  emit({ event: 'step_update', step_update: {
    step_index: 0, state: 'DONE', step_type: 'tool', tool_info: { name: 'search_web' }, duration_seconds: 0
  } });
  emit({ event: 'result', result: { response: 'Gemini connector answer' } });
  process.exit(0);
}

const { event, message } = JSON.parse(fs.readFileSync(0, 'utf8'));
if (event !== 'user' || typeof message?.content !== 'string') process.exit(2);
const settingsArg = value('--settings');
const settings = JSON.parse(settingsArg.startsWith('{') ? settingsArg : fs.readFileSync(settingsArg, 'utf8'));
const log = path.join(state, 'agy.log');
const n = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').length + 1 : 1;
fs.appendFileSync(log, JSON.stringify({ args, settings, promptBytes: Buffer.byteLength(message.content) }) + '\n');
fs.writeFileSync(path.join(state, `agy-prompt-${n}.txt`), message.content);
const id = 'gemini-test-conversation';
const usage = { input_tokens: 23, output_tokens: 9, total_tokens: 32 };
emit({ event: 'init', conversation_id: id, init: { permission_mode: 'request-review', model: 'reported-gemini' } });
const step = fields => emit({ event: 'step_update', step_update: { conversation_id: id, ...fields } });
const denied = process.env.FAKE_AGY_DENY === 'always' || (process.env.FAKE_AGY_DENY === 'once' && n === 1);
const result = { conversation_id: id, status: 'SUCCESS', response: '', usage };
if (denied) {
  result.denied_actions = ['command(npm test)'];
} else {
  step({ step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_url' });
  step({ step_index: 2, state: 'DONE', step_type: 'tool', tool_info: { name: 'read_url' }, duration_seconds: 0.1 });
  result.response = '<answer>Gemini answer</answer>\nVERDICT: REVISE: clarified the answer\n';
  step({ step_index: 3, state: 'DONE', step_type: 'agent_response', text_delta: result.response, usage });
}
emit({ event: 'result', result });
