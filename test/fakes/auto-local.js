'use strict';
// A local player with auto-pick on that needs no key and no server. It can be seated, and is never played.
require('../../lib/api-keys').inventory = () => [{ alias: 'qwen', default: true }];
require('../../lib/local-player').makePlayer = () => ({ id: 'local:qwen', name: 'Qwen', kind: 'local', api: true, busy: () => false });
require('../../lib/roster').verdict = async () => null;
