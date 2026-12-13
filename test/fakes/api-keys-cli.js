'use strict';

// Exercise the private file store on both POSIX test platforms without touching Keychain.
if (process.platform !== 'win32') Object.defineProperty(process, 'platform', { value: 'linux' });
require('./windows-dpapi');
// Windows has no native legacy slot. Exercise the same registry adoption with a made-up secret.
if (process.env.SPAR_TEST_LEGACY_API_KEY) {
  const secrets = require('../../lib/api-key-store');
  const store = secrets.store;
  secrets.legacyExists = () => true;
  secrets.store = (provider, record, dir) => record.secretRef === secrets.legacyRef
    ? { read: () => process.env.SPAR_TEST_LEGACY_API_KEY }
    : store(provider, record, dir);
}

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
  const openSync = fs.openSync;
  const renameSync = fs.renameSync;
  const registry = path.join(process.env.HOME, '.spar', 'api-keys', 'registry.json');
  const directory = path.dirname(registry);
  let directoryFd;
  if (process.platform === 'win32') {
    // Exercise the post-publication warning while keeping Windows publication and ACLs native.
    // Windows skips the directory flush, so enable that branch for just this injected failure.
    fs.renameSync = (source, destination) => {
      renameSync(source, destination);
      if (destination === registry) Object.defineProperty(process, 'platform', { value: 'linux' });
    };
    fs.openSync = (name, ...args) => {
      if (name !== directory) return openSync(name, ...args);
      Object.defineProperty(process, 'platform', { value: 'win32' });
      directoryFd = openSync(registry, 'r');
      return directoryFd;
    };
  }
  fs.fsyncSync = fd => {
    if ((fd === directoryFd || fs.fstatSync(fd).isDirectory()) && fs.existsSync(registry)) {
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
