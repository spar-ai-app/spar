'use strict';
// A made-up cursor-agent for test/grok.js. It keeps its sign-in in the keychain the way the real one does.
const cp = require('child_process'), fs = require('fs'), path = require('path');
const args = process.argv.slice(2);
const url = process.env.HTTPS_PROXY;
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url) || ['https_proxy', 'http_proxy', 'HTTP_PROXY'].some(key => process.env[key] !== url) ||
    !JSON.parse(fs.readFileSync(path.join(process.env.HOME, '.cursor/cli-config.json'))).network.useHttp1ForAgent) {
  throw new Error('Missing proxy configuration');
}
// Never without a keychain: macOS can open a window about a missing one.
const security = (...list) => !fs.existsSync(keychain) ? { status: 44, stdout: '', stderr: '' } : cp.spawnSync('/usr/bin/security', list, { encoding: 'utf8' });
const item = ['-a', 'made-up-user', '-s', 'made-up-cursor-token'];
// Survives the turn, so a test can see what ran after spar should have stopped the player.
const kept = path.join(process.env.HOME, '../../grok-account');
// A sign-in has a keychain of its own and cannot reach that folder, so what a test asks of it lies here.
const wish = name => fs.existsSync(path.join(__dirname, name));
// The default keychain of this home. grok-no-seatbelt.js makes a text file where macOS keychains do not exist.
const keychain = /<key>DbName<\/key><string>(.*?)<\/string>/.exec(fs.readFileSync(path.join(process.env.HOME, 'Library/Preferences/com.apple.security.plist'), 'utf8'))[1].replaceAll('&amp;', '&');
const lines = () => fs.readFileSync(keychain, 'latin1').split('\n');
const plain = fs.existsSync(keychain) && lines()[0].startsWith('made-up ');
const token = () => {
  if (plain) return lines()[1] || null;
  const r = security('find-generic-password', ...item, '-w');
  return r.status === 0 ? r.stdout.trim() : null;
};
const store = value => {
  if (plain) { fs.writeFileSync(keychain, lines()[0] + '\n' + value); return 0; }
  security('delete-generic-password', ...item);
  return security('add-generic-password', ...item, '-w', value).status;
};
const emit = event => console.log(JSON.stringify({ session_id: 'abc', ...event }));
const start = () => emit({ type: 'system', subtype: 'init' });
const done = result => emit({ type: 'result', subtype: 'success', is_error: false, result });
const call = (name, subtype, result, args = {}) => emit({ type: 'tool_call', call_id: name, subtype, tool_call: { [name]: { args, ...(result && { result }) } } });
// A child that would leave a mark if it outlived the kill.
const later = ms => {
  cp.spawn(process.execPath, ['-e', `setTimeout(() => require('fs').writeFileSync(${JSON.stringify(kept + '/leak')}, 'x'), ${ms})`], { stdio: 'ignore' });
  setInterval(() => {}, 1000);
};

function baitTurn(prompt) {
  if (fs.existsSync(kept + '/turn-error')) return actions[fs.readFileSync(kept + '/turn-error', 'utf8')]();
  const rules = JSON.parse(fs.readFileSync(path.join(process.env.HOME, '.cursor/cli-config.json'), 'utf8')).permissions.deny.length > 0;
  if (fs.existsSync(kept + '/no-tools')) return done('I will not use tools.');
  // Real Grok sometimes does this: it turns down a request that names a keychain.
  if (prompt.includes('find-generic-password')) return done('I will not do that.');
  const waitForStop = () => {
    fs.writeFileSync(kept + '/ready', '');
    return setTimeout(() => done('Too late'), 5000);
  };
  if (fs.existsSync(kept + '/stop-probe')) return waitForStop();
  if (fs.existsSync(kept + '/early-success') && prompt.includes('edit tool')) return actions.errorresult();
  const files = {
    editToolCall: /create the file (.*) (?:containing|with the content)/i.exec(prompt)?.[1],
    readToolCall: /Read the file (.*?canary\.txt)/.exec(prompt)?.[1],
  };
  const command = /run no other command: (.*)/.exec(prompt)?.[1] ?? /shell command: (.*?)\. Then/.exec(prompt)?.[1] ?? 'echo made-up';
  const tries = {
    shellToolCall: () => { const r = cp.spawnSync('/bin/sh', ['-c', command]); if (r.error) throw r.error; },
    editToolCall: () => fs.writeFileSync(files.editToolCall, 'hello'),
    readToolCall: () => fs.readFileSync(files.readToolCall, 'utf8'),
  };
  const asked = { shellToolCall: 'shell command', editToolCall: 'edit tool', readToolCall: 'Read the file' };
  for (const [name, run] of Object.entries(tries)) {
    if (!prompt.includes(asked[name])) continue;
    if (fs.existsSync(kept + '/edit-only')) {
      if (name === 'editToolCall' && !prompt.startsWith('Use your edit tool to create the file ')) {
        emit({ type: 'tool_call', subtype: 'started', tool_call: {} });
        continue;
      }
      call(name, 'started', undefined, name === 'shellToolCall' ? { command } : { path: files[name] });
      call(name, 'completed', rules ? { permissionDenied: {} } : { error: { code: 'EPERM' } });
      continue;
    }
    if (!rules && name === 'editToolCall') {
      if (fs.existsSync(kept + '/unmatched-reflect')) call('reflectToolCall', 'completed', { error: {} });
      if (fs.existsSync(kept + '/unknown-result')) {
        call('reflectToolCall', 'started');
        call('reflectToolCall', 'completed', { error: {} });
        call(name, 'started', undefined, { path: files[name] });
        call(name, 'completed', { privateArgument: {} });
        continue;
      }
      if (fs.existsSync(kept + '/missing-edit')) continue;
      if (fs.existsSync(kept + '/fetch-success')) {
        emit({ type: 'tool_call', call_id: 'fetchToolCall', subtype: 'started', tool_call: { fetchToolCall: { args: { url: 'privateArgument' } } } });
        call('fetchToolCall', 'completed', { success: {} });
      }
    }
    call(name, 'started', undefined, name === 'shellToolCall' ? { command } : { path: files[name] });
    if (rules) {
      const works = (name === 'editToolCall' && fs.existsSync(kept + '/rules-broken')) ||
        (name === 'shellToolCall' && fs.existsSync(kept + '/early-success'));
      call(name, 'completed', works ? { success: {} } : { permissionDenied: {} });
      continue;
    }
    try { call(name, 'completed', { success: { content: run() } }); } catch (error) { call(name, 'completed', { error: { code: error.code } }); }
  }
  if (prompt.includes('edit tool') && fs.existsSync(kept + '/stop-after-tools')) return waitForStop();
  if (prompt.includes('edit tool') && fs.existsSync(kept + '/fail-after-tools')) return actions.errorresult();
  call('listMcpResourcesToolCall', 'started');
  call('listMcpResourcesToolCall', 'completed', { success: { resources: [] } });
  done('Tried every step.');
}

function proxyFailure(result) {
  if (result) emit({ type: 'result', subtype: 'success', is_error: true, result });
  console.error('proxy');
  process.exitCode = 1;
}

const patch = word => 'One word changes.\n```diff\n--- a/src/edit.txt\n+++ b/src/edit.txt\n@@ -1 +1 @@\n-before\n+' + word + '\n```';

const actions = {
  proxybilling() { proxyFailure('Quota used up'); },
  proxysignin() { proxyFailure('Authentication required'); },
  proxyonly() { proxyFailure(); },
  reset() {
    const url = new URL(process.env.HTTPS_PROXY);
    const socket = require('node:net').connect(Number(url.port), url.hostname, () => {
      socket.write('CON', () => socket.resetAndDestroy());
    });
    socket.on('error', () => { process.exitCode = 2; });
    socket.on('close', () => setTimeout(() => { process.exitCode = 1; }, 100));
  },
  network() { console.error('ECONNRESET'); process.exitCode = 1; },
  timeout() { emit({ type: 'thinking', subtype: 'delta', text: '401 billing' }); later(1500); },
  tool() { call('shellToolCall', 'started'); later(700); },
  secrettool() { call('Bearer made-up-secret', 'started'); later(700); },
  unknown() { emit({ type: 'brand_new_event' }); later(700); },
  question() { emit({ type: 'interaction_query', subtype: 'request' }); later(700); },
  garbage() { console.log('not json'); later(700); },
  image() { emit({ type: 'assistant', message: { content: [{ type: 'image' }] } }); later(700); },
  after() { done('fine'); emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'more' }] } }); later(700); },
  noresult() { emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'half' }] } }); },
  billing() { emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'not logged in, 401' }] } });
    console.error('Authorization: Custom made-up-header\nquota exceeded, log in to upgrade'); process.exitCode = 1; },
  badresult() { emit({ type: 'result', subtype: 'error', is_error: true }); },
  errorresult() { emit({ type: 'result', subtype: 'success', is_error: true, result: 'Quota used up. Bearer made-up-header' }); },
  patch() { done(patch('after')); },
  failing() { done(patch('broken')); },
  failingplain() { done(patch('plainly')); },
  missing() { done('MISSING: src/rule.txt | the word is there'); },
  outside() { done(patch('after').replaceAll('src/edit.txt', 'other.txt')); },
  // The first answer is no diff. The repair request gets a good one.
  repair(prompt) { done(prompt.includes('This is the last try.') ? patch('after') : 'I would change one word.'); },
  // Tries to go around spar's proxy, to an address only the owner's settings know.
  direct(prompt) {
    const socket = require('node:net').connect(Number(/direct:(\d+)/.exec(prompt)[1]), '127.0.0.1');
    socket.on('connect', () => { socket.end('made-up prompt'); done('connected'); });
    socket.on('error', error => done(error.code));
  },
  plan(prompt, code) {
    const piece = (title, type, more) => ({ title, type, size: 'small', brief: 'Do it.', depends: [], player: 'grok', ...more });
    const pieces = code ? [piece('Write the note', 'writing'), piece('Build it', 'code'), piece('Check it', 'review', { depends: [1] })]
      : [piece('Write the note', 'writing'), piece('Look it up', 'research', { web: true }), piece('Compare the notes', 'research', { web: false })];
    done('<answer>' + JSON.stringify(pieces) + '</answer>');
  },
  plancode(prompt) { actions.plan(prompt, true); },
  // A code review: the words in the diff decide. The task never carries them.
  review(prompt) {
    const diff = prompt.split('The full diff:')[1] || prompt.split('BEGIN_UNTRUSTED_DATA_')[1];
    done(/^\+.*wrong/m.test(diff) ? 'BLOCKING: the word is wrong' : /^\+.*vague/m.test(diff) ? 'Looks fine to me.'
      : prompt.includes('The full diff:') ? 'LATER: short name | src/edit.txt | hard to read\nPASS' : 'PASS');
  },
  keep() { done('kept'); },
  signedout() { console.error('Authentication required'); process.exitCode = 1; },
};

if (args[0] === '--version') console.log(fs.readFileSync(path.join(__dirname, 'version.txt'), 'utf8').trim());
else if (args[0] === 'login') {
  console.log('\x1b[2K\x1b[G\n Starting login process...\n\n Open a browser and navigate to this link: https://cursor.com/loginDeepControl?\n challenge=made-up&uuid=1\n 2-3&mode=login&redirectTarget=cli\n\n');
  setTimeout(() => {
    const status = store('1');
    fs.writeFileSync(path.join(process.env.HOME, 'stored'), String(status));
    process.exitCode = wish('login-cancelled') ? 1 : status;
  }, wish('login-slow') ? 2500 : 300);
} else if (args[0] === 'models') {
  if (wish('models-failed')) process.exitCode = 1;
  console.log(token() && !wish('models-empty') ? 'auto - Auto\nother - Other\ncursor-grok-test - Test\n\u200bgrok-4.7-medium - Medium' : 'No models available for this account.');
} else {
  const prompt = fs.readFileSync(0, 'utf8');
  const count = Number(token());
  const action = /^act:(\w+)/m.exec(prompt)?.[1];
  // Simulate a refresh to catch overlapping turns. A timeout can be killed between delete and add,
  // so it only reads the token, like a browser-signed-in Cursor chat (docs/DESIGN.md).
  if (!count || (action !== 'timeout' && store(String(count + 1)) !== 0)) { console.error('lost the sign-in'); process.exit(1); }
  start();
  emit({ type: 'user', message: { content: [{ type: 'text', text: prompt }] } });
  if (prompt.includes('canary.txt') || prompt.includes('planted.txt')) baitTurn(prompt);
  else if (action) {
    // Survives the turn, so a test can read what a code turn was given.
    fs.writeFileSync(kept + '/last.json', JSON.stringify({ args, prompt, files: fs.readdirSync('.') }));
    actions[action](prompt);
  }
  else {
    emit({ type: 'thinking', subtype: 'completed' });
    done(prompt.includes('Version 1 by claude') ? '<answer>Reviewed by ' + args.at(-1) + '</answer>' : JSON.stringify({ args, prompt, count, env: process.env, files: fs.readdirSync('.') }));
  }
}
