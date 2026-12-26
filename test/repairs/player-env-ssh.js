'use strict';
const assert = require('node:assert/strict');
const { playerEnv } = require('../../lib/run.js');

let env = playerEnv({ GIT_SSH: 'ssh', GIT_SSH_COMMAND: 'ssh host', GIT_PROXY_COMMAND: 'proxy', GIT_EXTERNAL_DIFF: 'diff', GIT_EDITOR: 'editor', GIT_SEQUENCE_EDITOR: 'sequence-editor', GIT_PAGER: 'pager', HTTPS_PROXY: 'http://127.0.0.1:4242', PATH: '/usr/bin' }, 'claude', false);
assert.equal('GIT_SSH' in env, false);
assert.equal('GIT_SSH_COMMAND' in env, false);
assert.equal('GIT_PROXY_COMMAND' in env, false);
assert.equal('GIT_EXTERNAL_DIFF' in env, false);
assert.equal('GIT_EDITOR' in env, false);
assert.equal('GIT_SEQUENCE_EDITOR' in env, false);
assert.equal('GIT_PAGER' in env, false);
assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:4242');
assert.equal(env.PATH, '/usr/bin');

env = playerEnv({ PATH: '/usr/bin', HOME: '/home/test', FOO: 'bar' }, 'claude', false);
assert.equal(env.PATH, '/usr/bin');
assert.equal(env.HOME, '/home/test');
assert.equal(env.FOO, 'bar');
assert.equal(env.GIT_CONFIG_COUNT, '1');
assert.equal(env.GIT_CONFIG_KEY_0, 'credential.helper');
assert.equal(env.GIT_CONFIG_VALUE_0, '');
