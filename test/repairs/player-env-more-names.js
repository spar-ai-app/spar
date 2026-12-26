'use strict';

const assert = require('node:assert/strict');
const { playerEnv } = require('../../lib/run.js');

const has = (env, key) => Object.prototype.hasOwnProperty.call(env, key);

let out = playerEnv({ HF_TOKEN: 'x', GITLAB_TOKEN: 'x', APP_SECRET: 'x', PATH: '/bin', HOME: '/home/u' }, 'claude', false);
assert.equal(has(out, 'HF_TOKEN'), false);
assert.equal(has(out, 'GITLAB_TOKEN'), false);
assert.equal(has(out, 'APP_SECRET'), false);
assert.equal(out.PATH, '/bin');
assert.equal(out.HOME, '/home/u');

out = playerEnv({ CLAUDE_CODE_SESSION_ACCESS_TOKEN: 'x', CLAUDE_CODE_CLIENT_KEY_PASSPHRASE: 'x', PATH: '/bin' }, 'claude', false);
assert.equal(out.CLAUDE_CODE_SESSION_ACCESS_TOKEN, 'x');
assert.equal(out.CLAUDE_CODE_CLIENT_KEY_PASSPHRASE, 'x');
assert.equal(out.PATH, '/bin');

out = playerEnv({ CLAUDE_CODE_SESSION_ACCESS_TOKEN: 'x', CLAUDE_CODE_CLIENT_KEY_PASSPHRASE: 'x', PATH: '/bin' }, 'codex', false);
assert.equal(has(out, 'CLAUDE_CODE_SESSION_ACCESS_TOKEN'), false);
assert.equal(has(out, 'CLAUDE_CODE_CLIENT_KEY_PASSPHRASE'), false);
assert.equal(out.PATH, '/bin');

out = playerEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'x', PATH: '/bin' }, 'claude', false);
assert.equal(out.CLAUDE_CODE_OAUTH_TOKEN, 'x');

out = playerEnv({ CODEX_ACCESS_TOKEN: 'x', PATH: '/bin' }, 'codex', false);
assert.equal(out.CODEX_ACCESS_TOKEN, 'x');
