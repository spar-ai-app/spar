'use strict';

// Exercise the private file store on both POSIX test platforms without touching Keychain.
Object.defineProperty(process, 'platform', { value: 'linux' });
global.fetch = async (url, options) => {
  if (url !== 'https://api.anthropic.com/v1/messages') throw new Error('Unexpected endpoint');
  const secret = options.headers['x-api-key'];
  const alias = secret.endsWith('-studio') ? 'studio' : secret.endsWith('-lab') ? 'lab' : 'unexpected';
  const events = [
    { type: 'message_start', message: { usage: { input_tokens: 10 } } },
    { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Selected ' + alias + '. ' + secret } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 10 } },
    { type: 'message_stop' },
  ];
  return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n').join(''));
};

if (process.env.SPAR_TEST_FAIL_REGISTRY_DIR_SYNC === '1') {
  const fs = require('fs');
  const path = require('path');
  const fsyncSync = fs.fsyncSync;
  const registry = path.join(process.env.HOME, '.spar', 'api-keys', 'registry.json');
  fs.fsyncSync = fd => {
    if (fs.fstatSync(fd).isDirectory() && fs.existsSync(registry)) {
      throw Object.assign(new Error('Fixture directory sync failure'), { code: 'EIO' });
    }
    return fsyncSync(fd);
  };
}

if (process.env.SPAR_TEST_FAIL_REGISTRY_UNLOCK === '1') {
  const fs = require('fs');
  const path = require('path');
  const renameSync = fs.renameSync;
  fs.renameSync = (source, destination) => {
    if (path.basename(source) === 'registry.lock') {
      throw Object.assign(new Error('Fixture registry unlock failure'), { code: 'EIO' });
    }
    return renameSync(source, destination);
  };
}
