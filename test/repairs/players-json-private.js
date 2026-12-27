'use strict';
if (process.platform === 'win32') { console.log('skipped: the stand-in for the key store is for POSIX'); process.exit(0); }

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

async function main() {
  let home;
  let server;
  try {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-json-'));
    process.env.HOME = process.env.USERPROFILE = home;
    // Isolate spar's running-matches folder so real matches on this machine do not leak into the test.
    const tmp = path.join(home, 'tmp');
    fs.mkdirSync(tmp, { mode: 0o700 });
    process.env.TMPDIR = tmp;
    process.env.PATH = path.join(home, 'nothing');
    delete process.env.CODEX_HOME;
    fs.mkdirSync(path.join(home, '.spar'), { mode: 0o700 });
    const leak = '/Users/someone/private person@example.com https://10.1.2.3:8443 key-abc';
    const secret = 'made-up-' + 'secret-77';
    const keys = require('../../lib/api-keys');
    const status = require('../../lib/websync-status');
    const { runPlayers } = require('../../lib/players');
    keys.inventory = provider => provider === 'local' ? [{ alias: 'dead' }, { alias: 'broken' }] : [];
    keys.resolve = (provider, alias) => { if (alias === 'broken') throw new Error(leak); return { id: 'k1', alias: 'dead', url: 'http://127.0.0.1:' + port + '/v1', model: 'm', displayName: 'Dead', maxMinutes: 15, contextTokens: 4096, inputs: ['text'], auto: false, aliases: [] }; };
    keys.read = () => secret;
    keys.thinkMinutes = () => 5;
    status.websyncNotices = () => [leak];

    const http = require('node:http');
    let asked = 0;
    server = http.createServer(() => {});
    server.on('connection', socket => { asked++; socket.destroy(); });
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    const port = server.address().port;

    const out = [];
    await runPlayers(['list', '--json'], text => out.push(text));
    assert.ok(asked > 0, 'the local server was never asked');
    assert.equal(out.length, 1);
    const list = JSON.parse(out[0]);
    const byId = Object.fromEntries(list.players.map(p => [p.id, p]));
    assert.equal(byId['local:dead'].state, 'unavailable');
    assert.ok(byId['local:dead'].reason);
    assert.equal(byId['local:broken'].state, 'unavailable');
    assert.ok(byId['local:broken'].reason);
    assert.equal(byId['local:broken'].machine, null);
    assert.equal(byId.claude.state, 'unavailable');
    assert.equal(byId.claude.reason, 'not installed');
    assert.equal(byId.codex.state, 'unavailable');
    assert.equal(byId.codex.reason, 'not installed');
    for (const forbidden of ['someone', 'example.com', '10.1.2.3', 'key-abc', '127.0.0.1', home, path.basename(home), secret, ':' + port]) {
      assert.equal(out[0].includes(forbidden), false);
    }
    assert.deepEqual(list.notices, ['Chat sync needs attention. Run spar players list for details.']);

    require('../../lib/active').activeMatches = () => [{ players: ['anthropic@work:claude-opus-5-5', 'claude'] }, { players: ['claude'] }];
    const out2 = [];
    await runPlayers(['list', '--json'], text => out2.push(text));
    assert.equal(out2.length, 1);
    const list2 = JSON.parse(out2[0]);
    const byId2 = Object.fromEntries(list2.players.map(p => [p.id, p]));
    assert.equal(byId2.claude.running, 2);
    assert.equal(byId2['anthropic:claude-opus-5-5'].running, 1);
    assert.equal(byId2['anthropic:claude-fable-5-2'].running, 0);

    const lines = [];
    await runPlayers(['list'], text => lines.push(text));
    const expected = [
      "Active matches: 0",
      process.platform === 'darwin' ? "grok | Grok (via Cursor) | Mac only, after spar players signin grok and spar runs probe grok (chat, chat app and phone runs, code by proposed diff with --write-scope) | usage unknown" : "grok | Grok (via Cursor) | Grok (via Cursor) runs only on a Mac. spar cannot contain it on this computer, so it does not start it here. Choose another player, or use Grok through spar on your Mac. | usage unknown",
      "claude | claude | subscription sign-in | sign-in unknown | usage unknown",
      "gemini | gemini | subscription sign-in | not installed | sign-in unknown | usage unknown",
      "codex | codex | subscription sign-in | sign-in unknown | usage unknown",
      "anthropic:claude-fable-5-2 | anthropic | Claude API budget player (Claude Fable 5.2, chat matches and connector runs, not code) | usage unknown",
      "anthropic:claude-opus-5-5 | anthropic | Claude API budget player (Claude Opus 5.5, chat matches and connector runs, not code) | usage unknown",
      "anthropic:claude-sonnet-5-5 | anthropic | Claude API budget player (Claude Sonnet 5.5, chat matches and connector runs, not code) | usage unknown",
      "anthropic:claude-haiku-5-5 | anthropic | Claude API budget player (Claude Haiku 5.5, chat matches and connector runs, not code) | usage unknown",
      "gemini:gemini-2.5-flash-lite | gemini | Gemini API budget player (Gemini 2.5 Flash-Lite, chat matches and connector runs, not code) | usage unknown",
      "openai:gpt-6-luna | openai | OpenAI API budget player (GPT-6 Luna, chat matches and connector runs, not code) | usage unknown",
      "Cannot check local players on this computer.",
      "openrouter:<provider>/<model> | openrouter | API key reference (OPENROUTER_API_KEY) | sign-in unknown | usage unknown",
      '! ' + leak
    ];
    assert.deepEqual(lines, expected);

    const bin = path.join(home, 'nothing');
    fs.mkdirSync(bin);
    const mark = path.join(home, 'agy-calls');
    fs.writeFileSync(path.join(bin, 'agy'), '#!/bin/sh\necho "$@" >> "' + mark + '"\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(path.join(home, '.spar', 'profiles'), 'not a folder');
    const third = [];
    await runPlayers(['list', '--json'], text => third.push(text));
    const list3 = JSON.parse(third[0]);
    assert.ok(list3.notices.includes('The player folder cannot be read. Run spar players list for details.'));
    for (const player of list3.players) {
      if (player.kind === 'subscription') assert.equal(player.limits, null);
    }
    const calls = fs.existsSync(mark) ? fs.readFileSync(mark, 'utf8').split('\n') : [];
    assert.equal(calls.includes('usage'), false, 'usage was read although the folder failed its check');
  } finally {
    if (server) server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
