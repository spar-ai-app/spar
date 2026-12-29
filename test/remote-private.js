'use strict';

const assert = require('node:assert/strict');
const handoffUrl = require('./oauth-handoff');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

async function privateSession(write, runsOnly) {
  const { log, tailscaleLog, quickHost } = require('./fakes/remote-runtime');
  const { runRemote } = require('../lib/remote/cli');
  const { watch } = require('../lib/remote/monitor');
  const { probe } = require('../lib/remote/tunnel');
  const { storage } = require('../lib/remote/state');
  const { openHub, addProject, grant } = require('../lib/hub/store');
  const store = storage();
  const { hostname, provider, allProjects } = runsOnly ? { hostname: quickHost } : store.setup();
  const issuer = 'https://' + hostname;
  const request = (route, options) => fetch(issuer + route, options);
  const post = (route, data, form = false, token) => request(route, {
    method: 'POST',
    headers: {
      'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json',
      ...(token && { Authorization: 'Bearer ' + token })
    },
    body: form ? new URLSearchParams(data) : JSON.stringify(data)
  });
  const checkSecrets = !runsOnly && allProjects && !write;
  const serverLogs = [];
  const print = console.log;
  let capturingSecrets = false;
  if (checkSecrets) console.log = (...args) => {
    serverLogs.push(args.join(' '));
    if (!capturingSecrets) print(...args);
  };
  const realNow = Date.now;
  let offset = 0;
  Date.now = () => realNow() + offset;
  const start = runRemote(['start', runsOnly ? '--runs' : '--private']);
  start.catch(() => {});
  const monitor = new AbortController();
  const output = [];
  const watching = watch(store, { interval: 5, signal: monitor.signal, print: line => output.push(line) });
  try {
    let registration;
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        registration = await post('/register', { client_name: 'Test connector', redirect_uris: ['https://client.invalid/callback'] });
        if (registration.status === 201) break;
      } catch { /* activation starting */ }
      await delay(10);
    }
    assert.equal(registration?.status, 201);
    assert.equal(store.state().mode, runsOnly ? 'RUNS' : 'PRIVATE');
    // In runs mode the doctor checks the loopback bridge and the quick tunnel's OAuth discovery.
    assert.equal(await runRemote(['doctor']), 0);
    const signal = new AbortController().signal;
    assert.equal(await probe(issuer, issuer, 'different-activation', signal), false);
    assert.equal(await probe(issuer, issuer, store.state().run, signal, {
      fetcher: (url, options) => options.headers?.Origin ? new Response(null, { status: 200 }) : fetch(url, options)
    }), false);
    if (checkSecrets) {
      capturingSecrets = true;
      try {
        await require('./remote').checkSecretClients(request, path.join(os.homedir(), '.spar', 'remote'), runRemote, serverLogs);
      } finally {
        capturingSecrets = false;
      }
    }
    const { client_id: client } = await registration.json();
    assert.equal(store.config().clients.length, 0);
    const redirect = 'https://client.invalid/callback';
    const verifier = 'z'.repeat(48);
    const authorize = id => request('/authorize?' + new URLSearchParams({
      client_id: id, redirect_uri: redirect, response_type: 'code', code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url')
    }));
    const capture = async args => {
      const lines = [];
      const original = console.log;
      console.log = line => lines.push(line);
      try { await runRemote(args); } finally { console.log = original; }
      return lines.join('\n');
    };
    const html = await (await authorize(client)).text();
    const approval = html.match(/name="request_id" value="([^"]+)"/)[1];
    const csrf = html.match(/name="csrf" value="([^"]+)"/)[1];
    await delay(25);
    assert.equal(output.filter(line => line.includes('approval needed: spar remote approve ' + approval)).length, 1);
    assert.equal((await post('/authorize', { request_id: approval, csrf }, true)).status, 403);
    const runFlag = ['--runs', 'chosen'];
    const approvalRun = store.state().run;
    const initialRequests = store.pending(approvalRun, Date.now());
    if (runsOnly) {
      for (const flags of [runFlag, ['--global']]) {
        await assert.rejects(runRemote(['approve', approval, ...flags]), /running private connector/);
      }
    } else {
      const config = store.config({ mode: 'PRIVATE' });
      const record = config.clients.find(record => record.id === client);
      const original = { ...record };
      for (const [changes, reason] of [
        [{ revoked: true }, /expired or revoked client/],
        [{ pending_since: undefined, created: new Date(Date.now() - 660_000).toISOString() }, /expired or revoked client/],
        [{ created: undefined }, /Private remote registrations are invalid/],
        [{ created: 'not-a-date' }, /Private remote registrations are invalid/]
      ]) {
        Object.assign(record, original, changes);
        store.saveConfig(config, 'PRIVATE');
        await assert.rejects(runRemote(['approve', approval, ...runFlag]), reason);
        await assert.rejects(runRemote(['approve', approval]), reason);
        assert.deepEqual(store.pending(approvalRun, Date.now()), initialRequests);
      }
      Object.assign(record, original);
      store.saveConfig(config, 'PRIVATE');
      if (write) {
        store.savePending(approvalRun, initialRequests.map(({ clientId, ...request }) => request));
        for (const flags of [runFlag, ['--global']]) {
          await assert.rejects(runRemote(['approve', approval, ...flags]), /Start a new approval request/);
        }
      }
    }
    if (!runsOnly && !write) {
      const flags = ['approve', approval, '--runs', 'chosen'];
      const reject = async (args, message) => {
        await assert.rejects(runRemote(args), message);
        assert.equal((await post('/authorize', { request_id: approval, csrf }, true)).status, 403);
        const db = openHub(store.realLocation());
        try {
          assert.equal(db.prepare('SELECT 1 FROM connector_permissions WHERE account_id = ?').get(client), undefined);
          assert.equal(db.prepare('SELECT 1 FROM access_grants WHERE provider_account_id = ?').get(client), undefined);
        } finally { db.close(); }
      };
      await reject(flags.concat('--runs', 'missing', ...(allProjects ? ['--global'] : [])), /Unknown project/);
      if (!allProjects) {
        await reject(flags.concat('--runs', 'other'), /not selected/);
        await reject(flags.concat('--global'), /requires --all-projects/);
        const setup = store.setup();
        const missingProject = { ...setup, project: undefined };
        store.saveSetup(missingProject);
        try { await assert.rejects(runRemote(flags), /Private setup is incomplete/); }
        finally { store.saveSetup(setup); }
      }
      const requests = store.pending(approvalRun, Date.now());
      store.savePending(store.state().run, requests.map(record => ({ ...record, expires: Date.now() - 1 })));
      await reject(flags, /expired approval request/);
      store.savePending(store.state().run, requests);
    }
    await runRemote(allProjects
      ? ['approve', approval, '--runs', 'chosen', '--runs', 'other', '--global']
      : ['approve', approval, ...(!runsOnly && !write ? runFlag : [])]);
    const approved = await post('/authorize', { request_id: approval, csrf }, true);
    const code = handoffUrl(await approved.text()).searchParams.get('code');
    const tokenResponse = await post('/token', {
      grant_type: 'authorization_code', client_id: client, redirect_uri: redirect, code, code_verifier: verifier
    }, true);
    const { access_token: token } = await tokenResponse.json();
    assert.ok(token);
    async function staleSignIns() {
      // Reuse a registration that sat unfinished overnight, then finish through the CLI.
      for (const method of ['none', 'client_secret_post']) {
        const registration = await post('/register', { redirect_uris: [redirect], token_endpoint_auth_method: method });
        const { client_id, client_secret } = await registration.json();
        const lookup = id => store.config({ mode: store.state().mode }).clients.find(c => c.id === id);
        const created = lookup(client_id).created;
        offset = 19 * 60 * 60_000;
        try {
          if (method === 'client_secret_post') {
            const oldPage = await (await authorize(client_id)).text();
            const oldId = oldPage.match(/name="request_id" value="([^"]+)"/)[1];
            offset += 5 * 60_000;
            await assert.rejects(runRemote(['approve', oldId]), /expired approval request/);
          }
          const page = await (await authorize(client_id)).text();
          const request_id = page.match(/name="request_id" value="([^"]+)"/)[1];
          const csrf = page.match(/name="csrf" value="([^"]+)"/)[1];
          assert.equal((await post('/register', { redirect_uris: [redirect] })).status, 201);
          assert.equal(lookup(client_id).created, created);
          assert.equal(lookup(client).approved, true);
          await runRemote(['approve', request_id, ...(method === 'none' ? ['--like', client] : [])]);
          const consent = await post('/authorize', { request_id, csrf }, true);
          assert.equal(consent.status, 200);
          const code = handoffUrl(await consent.text()).searchParams.get('code');
          const exchange = await post('/token', {
            grant_type: 'authorization_code', client_id, redirect_uri: redirect, code, code_verifier: verifier,
            ...(client_secret && { client_secret })
          }, true);
          assert.ok((await exchange.json()).access_token);
        } finally { offset = 0; }
      }
    }
    const tool = async (name, args) => {
      const response = await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'spar_' + name, arguments: args } }, false, token);
      assert.equal(response.status, 200);
      return (await response.json()).result;
    };
    const list = async () => JSON.parse((await tool('list_projects', {})).content[0].text).items;
    const projectAccess = async () => (await list()).map(({ id, history, runs }) => ({ id, history, runs }));
    if (!write && !runsOnly) {
      assert.deepEqual(await projectAccess(), [
        { id: 'chosen', history: false, runs: true },
        ...(allProjects ? [{ id: 'other', history: false, runs: true }] : [])
      ]);
      assert.equal((await tool('get_project', { project: 'chosen' })).isError, true);
    }
    const imageRpc = async (name, args, bearer = token) => (await (await post('/mcp', {
      jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name, arguments: args }
    }, false, bearer)).json()).result;
    const checkImages = async names => {
      const start = () => imageRpc('generate_image', { prompt: 'Draw a circle' });
      assert.ok(!(await names()).includes('generate_image'));
      assert.match((await start()).content[0].text, /spar remote allow-images <client-id>/);
      await runRemote(['allow-images', client]);
      assert.ok((await names()).includes('generate_image'));
      assert.ok((await names()).includes('spar_get_image'));
      const fakeState = fs.mkdtempSync(path.join(os.homedir(), 'fake-image-'));
      const envChecks = require('./player-env');
      envChecks.track(fakeState);
      const settings = {
        ...envChecks.fixture,
        PATH: path.join(__dirname, 'fakes', 'bin') + path.delimiter + process.env.PATH,
        FAKE_STATE: fakeState, FAKE_IMAGE: 'yes', CODEX_HOME: path.join(fakeState, 'codex'),
        FAKE_SIGNED_OUT: '', FAKE_CODEX_VERSION: '1.0', FAKE_IMAGE_MISSING_FEATURE: '',
      };
      fs.mkdirSync(settings.CODEX_HOME, { mode: 0o700 });
      fs.writeFileSync(path.join(settings.CODEX_HOME, 'auth.json'), 'fixture auth', { mode: 0o600 });
      const previous = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
      Object.assign(process.env, settings);
      try {
        const mode = runsOnly ? 'RUNS' : 'PRIVATE';
        const configClient = () => store.config({ mode }).clients.find(item => item.id === client);
        // Off macOS the real platform already counts. Faking 'linux' on Windows also turns on the POSIX
        // file-mode checks in lib/remote/state.js, so the bridge refused its own config and answered 503.
        const platform = Object.getOwnPropertyDescriptor(process, 'platform');
        if (process.platform === 'darwin') Object.defineProperty(process, 'platform', { value: 'linux' });
        try {
          assert.match((await start()).content[0].text, /need macOS to resize/);
          assert.equal(configClient().image_usage, undefined);
          assert.equal(fs.existsSync(path.join(fakeState, 'args.log')), false);
        } finally { Object.defineProperty(process, 'platform', platform); }
        if (process.platform !== 'darwin') return;

        // Change the on-disk grant immediately after the bridge reads its request-scoped config.
        const clientsFile = path.join(os.homedir(), '.spar', 'remote', runsOnly ? 'runs-clients.json' : 'private-clients.json');
        for (const change of [{ images: false }, { revoked: true }]) {
          const read = fs.readFileSync;
          let reads = 0;
          fs.readFileSync = (file, ...args) => {
            const raw = read(file, ...args);
            if (file === clientsFile && ++reads === 2) {
              const clients = JSON.parse(raw);
              Object.assign(clients.find(item => item.id === client), change);
              store.saveConfig({ clients }, mode);
            }
            return raw;
          };
          try {
            assert.match((await start()).content[0].text, /spar remote allow-images/);
          } finally { fs.readFileSync = read; }
          const config = store.config({ mode });
          const record = config.clients.find(item => item.id === client);
          for (const [key, value] of Object.entries(change)) assert.equal(record[key], value);
          assert.equal(record.image_usage, undefined);
          Object.assign(record, { images: true, revoked: false });
          store.saveConfig(config, mode);
        }
        assert.equal(fs.existsSync(path.join(fakeState, 'args.log')), false);

        const waitForImage = async id => {
          for (let i = 0; i < 80; i++) {
            const result = await imageRpc('spar_get_image', { image_id: id });
            if (result.content[0].text !== 'Image generation is still running.') return result;
            await delay(25);
          }
          assert.fail('Image request did not finish');
        };
        process.env.FAKE_IMAGE_EVENTS = JSON.stringify([
          { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'Drawing a circle.', phase: 'commentary' } },
          { type: 'item.started', item: { id: 'item_1', type: 'tool_call', tool: 'exec' } },
          { type: 'item.started', item: { id: 'item_2', type: 'tool_call', tool: 'image_generation' } },
          { type: 'item.completed', item: { id: 'item_2', type: 'tool_call', tool: 'image_generation' } },
          { type: 'item.completed', item: { id: 'item_1', type: 'tool_call', tool: 'exec' } },
          { type: 'item.completed', item: { id: 'item_3', type: 'agent_message', text: 'Here is the circle.', phase: 'final_answer' } },
        ]);
        let started;
        let image_id;
        let next_tool;
        let result;
        try {
          started = await start();
          assert.equal(started.isError, undefined, JSON.stringify(started));
          ({ image_id, next_tool } = JSON.parse(started.content[0].text));
          assert.equal(next_tool, 'spar_get_image');
          result = await waitForImage(image_id);
          assert.equal(result.content[0].type, 'image', JSON.stringify(result));
        } finally {
          delete process.env.FAKE_IMAGE_EVENTS;
        }
        const launches = envChecks.verified(fakeState);
        assert.ok(launches.some(([bin, ...args]) => bin === 'codex' && args.includes('exec') &&
          args.some((arg, i) => arg === 'image_generation' && args[i - 1] === '--enable')), 'checked Codex image launch');
        assert.deepEqual(result.content[1], { type: 'text', text: 'Image generated.' });
        assert.equal(result.content.length, 2);
        for (let i = 0; i < 65; i++) {
          assert.equal((await imageRpc('spar_get_image', { image_id })).content[0].type, 'image');
        }
        if (runsOnly) {
          const registration = await post('/register', { client_name: 'Other image client', redirect_uris: [redirect] });
          const other = (await registration.json()).client_id;
          const form = await (await authorize(other)).text();
          const request_id = form.match(/name="request_id" value="([^"]+)"/)[1];
          const csrf = form.match(/name="csrf" value="([^"]+)"/)[1];
          await runRemote(['approve', request_id]);
          const response = await post('/authorize', { request_id, csrf }, true);
          const code = handoffUrl(await response.text()).searchParams.get('code');
          const exchange = await post('/token', {
            grant_type: 'authorization_code', client_id: other, redirect_uri: redirect, code, code_verifier: verifier
          }, true);
          const { access_token } = await exchange.json();
          await runRemote(['allow-images', other]);
          assert.match((await imageRpc('spar_get_image', { image_id }, access_token)).content[0].text, /request unavailable/);
        }
        const ledger = openHub(store.realLocation());
        try {
          const row = ledger.prepare("SELECT raw_json FROM matches WHERE json_extract(raw_json, '$.origin') = 'connector/remote' ORDER BY rowid DESC LIMIT 1").get();
          const match = require('../lib/hub/matches').matchDetails(ledger, row, -1, 0, false);
          assert.ok(match.artifact);
          assert.deepEqual(match.players.map(player => player.id), ['codex']);
          assert.doesNotMatch(JSON.stringify(match.turns), /picture\.png|"reply"|assistant_messages/);
          const messages = ledger.prepare(`SELECT role FROM messages m JOIN conversation_segments s
            ON s.id = m.segment_id WHERE s.conversation_id = ?`).all(match.id);
          assert.ok(messages.every(row => row.role !== 'assistant'));
          const args = fs.readFileSync(path.join(fakeState, 'args.log'), 'utf8');
          assert.match(args, /features\.shell_tool=false/);
          assert.doesNotMatch(args, /^claude |--image/m);
        } finally { ledger.close(); }
        assert.equal(configClient().image_usage.count, 1);

        // The bridge stays up while the player reports a new version with a required feature missing.
        process.env.FAKE_CODEX_VERSION = '2.0';
        process.env.FAKE_IMAGE_MISSING_FEATURE = 'apps';
        const updated = await start();
        const rejected = await waitForImage(JSON.parse(updated.content[0].text).image_id);
        assert.equal(rejected.isError, true);
        assert.match(rejected.content[0].text, /Image generation failed/);
        assert.equal(fs.readFileSync(path.join(fakeState, 'features.log'), 'utf8'), 'list\nlist\n');
        assert.equal(fs.readFileSync(path.join(fakeState, 'image-homes.log'), 'utf8').trim().split('\n').length, 1);

        let config = store.config({ mode });
        let record = config.clients.find(item => item.id === client);
        assert.equal(record.image_usage.count, 2);
        const missingBefore = process.env.FAKE_IMAGE_MISSING_FEATURE;
        const eventsBefore = process.env.FAKE_IMAGE_EVENTS;
        process.env.FAKE_IMAGE_MISSING_FEATURE = '';
        process.env.FAKE_IMAGE_EVENTS = JSON.stringify([{ type: 'item.completed', item: { type: 'command_execution' } }]);
        const countLedger = openHub(store.realLocation());
        let remoteBefore;
        try {
          remoteBefore = countLedger.prepare("SELECT count(*) AS n FROM matches WHERE json_extract(raw_json, '$.origin') = 'connector/remote'").get().n;
        } finally { countLedger.close(); }
        try {
          const guardedStart = await start();
          const guarded = await waitForImage(JSON.parse(guardedStart.content[0].text).image_id);
          assert.equal(guarded.isError, true);
          assert.equal(guarded.content[0].text, 'Image generation failed.');
          assert.doesNotMatch(JSON.stringify(guarded), /unexpected activity|command_execution|discarded/);
          const guardedLedger = openHub(store.realLocation());
          try {
            const remoteAfter = guardedLedger.prepare("SELECT count(*) AS n FROM matches WHERE json_extract(raw_json, '$.origin') = 'connector/remote'").get().n;
            assert.equal(remoteAfter, remoteBefore + 1);
            const guardedRow = guardedLedger.prepare("SELECT raw_json FROM matches WHERE json_extract(raw_json, '$.origin') = 'connector/remote' ORDER BY rowid DESC LIMIT 1").get();
            const guardedMatch = require('../lib/hub/matches').matchDetails(guardedLedger, guardedRow, -1, 0, false);
            assert.equal(guardedMatch.outcome.error, 'Image generation failed.');
            assert.doesNotMatch(JSON.stringify(guardedMatch), /unexpected activity|command_execution|discarded/);
          } finally { guardedLedger.close(); }
        } finally {
          if (missingBefore === undefined) delete process.env.FAKE_IMAGE_MISSING_FEATURE;
          else process.env.FAKE_IMAGE_MISSING_FEATURE = missingBefore;
          if (eventsBefore === undefined) delete process.env.FAKE_IMAGE_EVENTS;
          else process.env.FAKE_IMAGE_EVENTS = eventsBefore;
        }
        const latestConfig = store.config({ mode });
        const latestRecord = latestConfig.clients.find(item => item.id === client);
        if (JSON.stringify(latestRecord) !== JSON.stringify(record)) {
          config = latestConfig;
          record = latestRecord;
        }
        record.image_usage.count = 20;
        // chat-labels: the real store keeps a known app name and rejects anything else.
        record.initializedApp = 'Gemini';
        store.saveConfig(config, mode);
        assert.equal(store.config({ mode }).clients.find(item => item.id === client).initializedApp, 'Gemini');
        record.initializedApp = 'Evil<script>';
        store.saveConfig(config, mode);
        assert.throws(() => store.config({ mode }), /registrations are invalid/);
        record.initializedApp = 'Gemini';
        store.saveConfig(config, mode);
        assert.match((await start()).content[0].text, /daily image limit/);
        await runRemote(['deny-images', client]);
        assert.ok(!(await names()).includes('generate_image'));
        assert.ok(!(await names()).includes('spar_get_image'));
        assert.match((await imageRpc('spar_get_image', { image_id })).content[0].text, /allow-images/);
      } finally {
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        fs.rmSync(fakeState, { recursive: true, force: true });
      }
    };
    if (runsOnly) {
      const metadata = await (await request('/.well-known/oauth-authorization-server')).json();
      assert.deepEqual(metadata.scopes_supported, ['continuity:run']);
      const tools = async () => {
        const response = await post('/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/list' }, false, token);
        return (await response.json()).result.tools.map(tool => tool.name);
      };
      assert.deepEqual(new Set(await tools()), new Set([...require('../lib/hub/runs').runTools, 'spar_list_projects']));
      assert.deepEqual(await projectAccess(), []);
      await checkImages(tools);
      const player = 'openrouter:test/model';
      const setup = openHub(store.realLocation());
      try {
        setup.prepare('INSERT OR IGNORE INTO connector_api_players VALUES (?, ?, ?)').run(player, 'test-provider', 2);
        grant(setup, client, 'chosen');
        grant(setup, client, 'other');
      } finally { setup.close(); }
      const direct = { project: 'chosen', task: 'Question', players: [player], turns: 1 };
      assert.equal((await tool('plan_run', direct)).isError, true);
      // Asking for run access over the remote connector is refused with the command, never prompted.
      const ask = await tool('request_run_access', { project: 'chosen', reason: 'Need runs' });
      assert.equal(ask.isError, true);
      assert.match(ask.content[0].text, /^Remote connections cannot request run access\. Runs for them are turned on per project by the owner\. Ask the owner to run: spar runs grant "[^"]+" --project-id "chosen" continuity:run\nProject: "Chosen"$/);
      const { runOwner } = require('../lib/hub/run-owner');
      runOwner(['grant', client, 'chosen', 'continuity:run']);
      assert.deepEqual(await projectAccess(), [{ id: 'chosen', history: false, runs: true }]);
      assert.match((await tool('plan_run', direct)).content[0].text, /plan_id/);
      // An internal failure reaches the app as one fixed sentence, never as the local error text.
      const broken = JSON.parse((await tool('plan_run', direct)).content[0].text).plan_id;
      const ledger = openHub(store.realLocation());
      try { ledger.prepare('UPDATE connector_runs SET plan = ? WHERE id = ?').run('{"players":', broken); }
      finally { ledger.close(); }
      const failure = await tool('start_run', { plan_id: broken });
      assert.equal(failure.isError, true);
      assert.equal(failure.content[0].text, 'spar on the computer had an internal error. This is not a missing permission. ' +
        'Before you try again, look with spar_list_runs whether the run started.');
      // Refusals written for the calling app still arrive in full.
      assert.match((await tool('start_run', { plan_id: 'missing' })).content[0].text, /^Run access denied\. 0 held conversations\.$/);
      assert.match((await tool('plan_run', { ...direct, players: ['codex'] })).content[0].text, /Codex\) is unavailable for connector runs\. Run spar runs probe codex to verify this machine\./);
      // The refusal keeps its reason first and may add the players that work right now.
      const geminiRefusal = (await tool('consult', { project: 'chosen', player: 'gemini', question: 'Question', web: true })).content[0].text;
      assert.ok(geminiRefusal.startsWith(require('../lib/connector-recipes').geminiProbeNotice()), geminiRefusal);
      assert.equal((await tool('get_project', { project: 'chosen' })).isError, true);
      assert.equal((await tool('list_conversations', {})).isError, true);
      assert.equal((await tool('get_conversation', { conversation: 'other-chat' })).isError, true);
      const greet = async () => (await (await post('/mcp', { jsonrpc: '2.0', id: 4, method: 'initialize',
        params: { protocolVersion: '2025-11-25' } }, false, token)).json()).result.instructions;
      assert.doesNotMatch(await greet(), /spar_save_conversation/);
      runOwner(['grant', client, 'chosen', 'continuity:history:write']);
      assert.match(await greet(), /spar_save_conversation/);
      assert.ok((await tools()).includes('spar_save_conversation'));
      const saved = await tool('save_conversation', { project: 'cHoSeN', chat_id: 'session', messages: [
        { id: '001', role: 'user', content: 'Write-only app save' }
      ] });
      assert.deepEqual(JSON.parse(saved.content[0].text), { saved: 1 });
      const conflict = await tool('save_conversation', { project: 'cHoSeN', chat_id: 'session', messages: [
        { id: '001', role: 'user', content: 'Changed reply' }, { id: '001', role: 'user', content: 'Another reply' }
      ] });
      assert.deepEqual(JSON.parse(conflict.content[0].text), { saved: 0, same_id_different_text: 2 });
      const projects = openHub(store.realLocation());
      try {
        const duplicate = addProject(projects, 'CHOSEN');
        projects.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(client, duplicate, 'continuity:run');
        try {
          const ambiguous = await tool('plan_run', { ...direct, project: 'cHoSeN' });
          assert.equal(ambiguous.isError, true);
          assert.equal(ambiguous.content[0].text, 'Several projects match; use the project id.');
          assert.match((await tool('plan_run', direct)).content[0].text, /plan_id/);
        } finally {
          projects.prepare('DELETE FROM projects WHERE id = ?').run(duplicate);
        }
      } finally { projects.close(); }
      const { client_id: next } = await (await post('/register', { client_name: 'Test connector', redirect_uris: [redirect] })).json();
      runOwner(['grant', next, 'chosen', 'continuity:run']);
      const ledgerCopy = openHub(store.realLocation());
      try {
        const scopes = () => ledgerCopy.prepare('SELECT scope FROM connector_permissions WHERE account_id = ? ORDER BY scope')
          .all(next).map(row => row.scope);
        const nextForm = async () => {
          const page = await (await authorize(next)).text();
          return { request_id: page.match(/name="request_id" value="([^"]+)"/)[1],
            csrf: page.match(/name="csrf" value="([^"]+)"/)[1] };
        };
        const first = await nextForm();
        const afterAuthorize = scopes();
        const plain = async id => capture(['approve', id]).catch(error => error.message);
        ledgerCopy.exec('BEGIN IMMEDIATE');
        let locked;
        try { locked = await plain(first.request_id); } finally { ledgerCopy.exec('ROLLBACK'); }
        const config = store.config({ mode: 'RUNS' });
        const record = config.clients.find(c => c.id === next);
        const created = record.created;
        record.created = new Date(Date.now() - 601_000).toISOString();
        store.saveConfig(config, 'RUNS');
        const renewed = await nextForm();
        const expired = await plain(renewed.request_id);
        const source = client.slice(-8);
        record.created = created;
        store.saveConfig(config, 'RUNS');
        assert.deepEqual({ locked, expired, afterAuthorize }, {
          locked: 'Request approved.', afterAuthorize: ['continuity:run'],
          expired: `Missing access for Test connector. ${source} had chat saving in Chosen. To copy all its grants now, run spar remote approve ${renewed.request_id} --like ${source} (after sign-in: spar remote grant-like ${next.slice(-8)} ${source})\nRequest approved.`
        });
        const denied = await nextForm();
        await runRemote(['approve', denied.request_id, '--like', client]);
        await runRemote(['deny', denied.request_id]);
        assert.deepEqual(scopes(), ['continuity:run']);
        const replaced = await nextForm();
        await runRemote(['approve', replaced.request_id, '--like', client]);
        const accepted = await nextForm();
        assert.deepEqual(scopes(), ['continuity:run']);
        await runRemote(['approve', accepted.request_id, '--like', client]);
        assert.equal((await post('/authorize', accepted, true)).status, 200);
        assert.deepEqual(scopes(), ['continuity:history:write', 'continuity:run']);
      } finally { ledgerCopy.close(); }
      await staleSignIns();
      await runRemote(['revoke', client]);
      const revoked = await post('/mcp', { jsonrpc: '2.0', id: 3, method: 'tools/list' }, false, token);
      assert.equal(revoked.status, 401);
      return;
    }
    const { runOwner } = require('../lib/hub/run-owner');
    const runToolNames = async () => (await (await post('/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/list' }, false, token))
      .json()).result.tools.map(item => item.name);
    const firstTools = await runToolNames();
    const { runTools } = require('../lib/hub/runs');
    assert.deepEqual(new Set(firstTools.filter(name => runTools.has(name))), write ? new Set() : runTools);
    assert.equal((await tool('list_players', { project: 'chosen' })).isError ?? false, write);
    if (allProjects) {
      assert.equal((await tool('list_players', { project: 'other' })).isError ?? false, false);
      const held = await tool('get_conversation', { conversation: 'global-chat' });
      assert.equal(held.isError, true);
      assert.deepEqual(held, await tool('get_conversation', { conversation: 'missing-chat' }));
      const listed = await tool('list_conversations', {});
      assert.ok(!JSON.parse(listed.content[0].text).items.some(item => item.id === 'global-chat'));
      assert.doesNotMatch(JSON.stringify([held, listed]), /global title/);
      const hub = openHub(store.realLocation());
      try {
        assert.equal(require('../lib/hub/quarantine').release(hub, 'global-chat').released, 1);
      } finally { hub.close(); }
      assert.match((await tool('get_conversation', { conversation: 'global-chat' })).content[0].text, /global title/);
    }
    if (!write) {
      const register = () => post('/register', { redirect_uris: [redirect] });
      const requestFor = async id => {
        const page = await (await authorize(id)).text();
        return {
          request_id: page.match(/name="request_id" value="([^"]+)"/)[1],
          csrf: page.match(/name="csrf" value="([^"]+)"/)[1]
        };
      };
      const grantCounts = id => {
        const db = openHub(store.realLocation());
        try {
          return [
            db.prepare('SELECT COUNT(*) AS count FROM access_grants WHERE provider_account_id = ?').get(id).count,
            db.prepare('SELECT COUNT(*) AS count FROM connector_permissions WHERE account_id = ?').get(id).count
          ];
        } finally { db.close(); }
      };
      if (allProjects) {
        const retry = await requestFor(client);
        await runRemote(['deny', retry.request_id]);
        assert.deepEqual(grantCounts(client), [1, 2]);
        await runRemote(['ungrant', client, 'global']);
      }
      for (const outcome of ['registration expiry', 'deny', 'request expiry', 'replacement']) {
        const { client_id: abandoned } = await (await register()).json();
        const abandonedRequest = await requestFor(abandoned);
        await runRemote(['approve', abandonedRequest.request_id, ...runFlag, ...(allProjects ? ['--global'] : [])]);
        const globalGrants = allProjects ? 1 : 0;
        assert.deepEqual(grantCounts(abandoned), [globalGrants, 1]);
        if (outcome === 'registration expiry') {
          const db = openHub(store.realLocation());
          try { grant(db, abandoned, 'chosen'); }
          finally { db.close(); }
          assert.deepEqual(grantCounts(abandoned), [globalGrants + 1, 1]);
          const config = store.config({ mode: 'PRIVATE' });
          const stale = config.clients.find(record => record.id === abandoned);
          stale.created = stale.pending_since = new Date(Date.now() - 660_000).toISOString();
          store.saveConfig(config, 'PRIVATE');
          assert.equal((await register()).status, 201);
          assert.ok(!store.config({ mode: 'PRIVATE' }).clients.some(record => record.id === abandoned));
        } else {
          if (outcome === 'deny') {
            await runRemote(['deny', abandonedRequest.request_id]);
            assert.deepEqual(grantCounts(abandoned), [0, 0], outcome);
          } else if (outcome === 'request expiry') {
            const requests = store.pending(approvalRun, Date.now());
            requests.find(record => record.id === abandonedRequest.request_id).expires = Date.now() - 1;
            store.savePending(approvalRun, requests);
          }
          if (outcome === 'replacement') {
            const requests = store.pending(approvalRun, Date.now());
            await store.lockAsync(async () => {
              assert.equal((await authorize(abandoned)).status, 503);
              assert.deepEqual(store.pending(approvalRun, Date.now()), requests);
              assert.deepEqual(grantCounts(abandoned), [globalGrants, 1]);
            }, 'operation');
          }
          const replacement = await requestFor(abandoned);
          await runRemote(['approve', replacement.request_id]);
          assert.equal((await post('/authorize', abandonedRequest, true)).status, 403, outcome);
          assert.equal((await post('/authorize', replacement, true)).status, 200, outcome);
        }
        assert.deepEqual(grantCounts(abandoned), [0, 0], outcome);
      }
    }
    runOwner(['grant', client, 'other', 'continuity:run']);
    assert.equal((await tool('list_players', { project: 'other' })).isError ?? false, !allProjects);
    runOwner(['grant', client, 'chosen', 'continuity:run']);
    assert.ok((await runToolNames()).includes('spar_list_players'));
    assert.ok(!firstTools.includes('generate_image'));
    if (!write) await checkImages(runToolNames);
    assert.equal((await tool('list_players', { project: 'chosen' })).isError ?? false, false);
    const remoteLedger = openHub(store.realLocation());
    try { remoteLedger.prepare('INSERT OR IGNORE INTO connector_api_players VALUES (?, ?, ?)').run('openrouter:test/model', 'test-provider', 2); }
    finally { remoteLedger.close(); }
    const preview = await tool('plan_run', { project: 'chosen', task: 'Question', players: ['openrouter:test/model'], turns: 1 });
    const plan = JSON.parse(preview.content[0].text).plan_id;
    const pending = JSON.parse((await tool('get_run', { run_id: plan, cursor: 0, wait_seconds: 1 })).content[0].text);
    assert.equal(pending.status, 'planned');
    assert.equal(pending.cursor, 0);
    const history = openHub(store.realLocation());
    try {
      const seed = history.prepare(`INSERT INTO connector_runs (id, account_id, project_id, plan, created, started)
        SELECT ?, account_id, project_id, plan, created, created FROM connector_runs WHERE id = ?`);
      for (let i = 0; i < 5; i++) seed.run('repeat-' + i, plan);
      const created = history.prepare('SELECT created FROM connector_runs WHERE id = ?').get(plan).created;
      const expectLoop = async () => {
        const result = await tool('start_run', { plan_id: plan });
        assert.equal(result.isError, true);
        assert.equal(result.content[0].text, 'Run loop detected. This task is paused until ' +
          new Date(Date.parse(created) + 600000).toISOString() + ' (resets in 10 min).');
      };
      await expectLoop();
      for (let i = 5; i < 60; i++) seed.run('repeat-' + i, plan);
      await expectLoop();
      const other = await tool('plan_run', { project: 'chosen', task: 'Different question', players: ['openrouter:test/model'], turns: 1 });
      const burst = await tool('start_run', { plan_id: JSON.parse(other.content[0].text).plan_id });
      assert.equal(burst.isError, true);
      const trip = history.prepare("SELECT clears FROM connector_guard_trips WHERE guard = 'burst' ORDER BY rowid DESC").get();
      assert.equal(burst.content[0].text, 'Run burst detected. New starts for this account are paused until ' +
        new Date(trip.clears).toISOString() + ' (resets in 5 min).');
      history.exec("DELETE FROM connector_runs WHERE id LIKE 'repeat-%'");
      history.exec("UPDATE connector_guard_trips SET clears = clears - 300001 WHERE guard = 'burst'");
    } finally { history.close(); }
    assert.equal(JSON.parse((await tool('start_run', { plan_id: plan, wait_seconds: 0 })).content[0].text).run_id, plan);
    let state;
    for (let attempt = 0; attempt < 20; attempt++) {
      state = JSON.parse((await tool('get_run', { run_id: plan })).content[0].text);
      if (state.status !== 'running') break;
      await delay(10);
    }
    assert.equal(state.error_code, 'api_cap_unverified');
    runOwner(['ungrant', client, 'chosen', 'continuity:run']);
    const lostRun = await tool('get_run', { run_id: plan });
    assert.equal(lostRun.isError, true);
    assert.ok(lostRun.content[0].text.includes('spar remote grant ' + client.slice(-8) + ' ' + plan + ' --for-run'));
    await runRemote(['grant', client.slice(-8), plan, '--for-run']);
    assert.ok(!(await tool('get_run', { run_id: plan })).isError);
    runOwner(['ungrant', client, 'chosen', 'continuity:run']);
    assert.deepEqual(await projectAccess(), allProjects ? [{ id: 'other', history: false, runs: true }] : []);
    if (allProjects) runOwner(['ungrant', client, 'other', 'continuity:run']);
    assert.deepEqual(await list(), []);
    if (allProjects) {
      assert.equal((await tool('get_conversation', { conversation: 'global-chat' })).isError, true);
      await assert.rejects(runRemote(['grant', client, 'global', '--checkpoint-write']), /read access only/);
      await runRemote(['grant', client, 'global']);
      assert.match((await tool('get_conversation', { conversation: 'global-chat' })).content[0].text, /global title/);
      assert.deepEqual(await list(), []);
      await runRemote(['ungrant', client, 'global']);
      assert.equal((await tool('get_conversation', { conversation: 'global-chat' })).isError, true);
      await runRemote(['grant', client, 'other']);
      assert.deepEqual((await list()).map(project => project.id), ['other']);
      await runRemote(['ungrant', client, 'other']);
    } else {
      await assert.rejects(runRemote(['grant', client, 'other']), /unselected project/);
      await assert.rejects(runRemote(['grant', client, 'global']), /requires --all-projects/);
    }
    if (!write) await assert.rejects(runRemote(['grant', client, 'chosen', '--checkpoint-write']), /does not allow/);
    await runRemote(['grant', client, 'chosen']);
    assert.equal((await tool('create_checkpoint', { project: 'chosen', objective: 'checkpoint marker' })).isError, true);
    if (write) await runRemote(['grant', client, 'chosen', '--checkpoint-write']);

    // Simulate stale or locally inserted grants, including the checkpoint grant.
    const db = openHub(store.realLocation());
    if (!allProjects) grant(db, client, 'other');
    if (!write) db.prepare('INSERT INTO remote_checkpoint_grants VALUES (?, ?)').run(client, 'chosen');
    db.close();

    assert.deepEqual(await projectAccess(), [{ id: 'chosen', history: true, runs: false }]);
    assert.equal((await tool('get_conversation', { conversation: 'other-chat' })).isError, true);
    assert.equal((await tool('get_project', { project: 'other' })).isError, true);
    const saved = await tool('create_checkpoint', { project: 'cHoSeN', objective: 'checkpoint marker' });
    if (write) assert.ok(JSON.parse(saved.content[0].text).id);
    else assert.equal(saved.isError, true);
    assert.match((await tool('get_project', { project: 'cHoSeN' })).content[0].text, /chosen instructions/);
    if (allProjects) {
      const projects = openHub(store.realLocation());
      try {
        const duplicate = addProject(projects, 'CHOSEN');
        try {
          grant(projects, client, duplicate);
          const ambiguous = await tool('get_project', { project: 'cHoSeN' });
          assert.equal(ambiguous.isError, true);
          assert.equal(ambiguous.content[0].text, 'Several projects match; use the project id.');
          const exact = await tool('get_project', { project: 'chosen' });
          assert.equal(exact.isError ?? false, false);
          assert.match(exact.content[0].text, /chosen instructions/);
        } finally {
          projects.prepare('DELETE FROM access_grants WHERE provider_account_id = ? AND project_id = ?').run(client, duplicate);
          projects.prepare('DELETE FROM projects WHERE id = ?').run(duplicate);
        }
      } finally { projects.close(); }
    }
    store.audit({ client_id: client, tool: 'spar_get_project', project: 'spar_access_' + 'a'.repeat(48), result: 'error', bytes: 0 });
    await delay(25);
    assert.ok(output.some(line => line.includes('project [redacted]')));
    assert.ok(output.some(line => /client [0-9a-f]{8} \| spar_get_project \| project chosen \| ok \| \d+ bytes/.test(line)));
    assert.doesNotMatch(output.join('\n'), /chosen instructions|checkpoint marker|spar_access_|spar_code_|https:\/\/client/);

    // spar remote revoke: while the bridge runs only the bridge writes the sign-in file; with no bridge the command does.
    const tokensFile = path.join(os.homedir(), '.spar', 'remote', 'private-tokens.json');
    const signedInClients = () => JSON.parse(fs.readFileSync(tokensFile, 'utf8')).families.map(family => family.client_id);
    const { client_id: second } = await (await post('/register', { client_name: 'Test connector', redirect_uris: [redirect] })).json();
    const secondPage = await (await authorize(second)).text();
    const secondRequest = {
      request_id: secondPage.match(/name="request_id" value="([^"]+)"/)[1],
      csrf: secondPage.match(/name="csrf" value="([^"]+)"/)[1]
    };
    const denied = await tool('consult', { project: 'spar_access_' + 'b'.repeat(48) });
    assert.doesNotMatch(denied.content[0].text, /spar_access_/);
    // A project this client has no grant for is neither confirmed nor named in the command.
    const unknown = await tool('consult', { project: 'Nowhere' });
    assert.equal(unknown.isError, true);
    assert.match(unknown.content[0].text, /project ID/);
    assert.doesNotMatch(unknown.content[0].text, /spar remote grant|Nowhere/);
    for (const [name, flag] of [['save_conversation', '--save'], ['list_players', '--run']]) {
      const refusal = await tool(name, { project: 'chosen' });
      assert.equal(refusal.isError, true);
      assert.ok(refusal.content[0].text.includes('spar remote grant ' + client.slice(-8) + ' --project-id "chosen" ' + flag), refusal.content[0].text);
      await runRemote(['grant', client.slice(-8), 'chosen', flag]);
      if (flag === '--save') {
        const saveOnly = await runToolNames();
        assert.ok(saveOnly.includes('spar_save_conversation') && !saveOnly.includes('spar_run'));
      }
    }
    assert.ok((await runToolNames()).includes('spar_save_conversation'));
    const chat = await tool('save_conversation', { project: 'chosen', chat_id: 'private-session',
      messages: [{ id: '001', role: 'user', content: 'Private save' }] });
    assert.equal(JSON.parse(chat.content[0].text).saved, 1);
    await runRemote(['allow-images', client]);
    if (allProjects) await runRemote(['grant', client, 'global']);
    const approve = ['approve', secondRequest.request_id];
    const config = store.config({ mode: 'PRIVATE' });
    const collision = { ...config.clients.find(c => c.id === client), id: client.slice(0, 12) + 'abcdef00' + client.slice(20) };
    config.clients.push(collision);
    store.saveConfig(config, 'PRIVATE');
    await assert.rejects(runRemote([...approve, '--like', client.slice(-8)]), /Ambiguous client ID/);
    config.clients.pop();
    store.saveConfig(config, 'PRIVATE');
    await assert.rejects(runRemote([...approve, '--like', client, '--runs', 'missing']), /Unknown project/);
    const warning = await capture(approve);
    const pendingAccess = openHub(store.realLocation());
    try {
      assert.equal(pendingAccess.prepare('SELECT 1 FROM connector_permissions WHERE account_id = ?').get(second), undefined);
    } finally { pendingAccess.close(); }
    assert.ok(warning.includes('runs in Chosen') && warning.includes('chat saving') &&
      warning.includes('spar remote approve ' + secondRequest.request_id + ' --like ' + client.slice(-8)) &&
      warning.includes('spar remote grant-like ' + second.slice(-8) + ' ' + client.slice(-8)), warning);
    await runRemote([...approve, '--like', client.slice(-8), ...(allProjects ? ['--runs', 'other'] : [])]);
    assert.equal(await capture(approve), 'Request approved.');
    const secondApproval = await post('/authorize', secondRequest, true);
    const secondCode = handoffUrl(await secondApproval.text()).searchParams.get('code');
    assert.equal((await post('/token', {
      grant_type: 'authorization_code', client_id: second, redirect_uri: redirect, code: secondCode, code_verifier: verifier
    }, true)).status, 200);
    assert.ok(signedInClients().includes(client) && signedInClients().includes(second));
    const listing = async () => JSON.parse(await capture(['clients'])).find(row => row.id === second);
    const copy = await listing();
    assert.ok(copy.images && copy.canSave && copy.runProjects.includes('Chosen'));
    if (allProjects) assert.ok(copy.global && copy.runProjects.length === 2);
    assert.deepEqual(copy.projects, JSON.parse(await capture(['clients'])).find(row => row.id === client).projects);
    runOwner(['ungrant', second, 'chosen', 'continuity:history:write']);
    assert.equal((await listing()).canSave, false);
    await staleSignIns();
    const beforeRevoke = fs.readFileSync(tokensFile, 'utf8');
    await runRemote(['revoke', client]);
    await runRemote(['grant-like', second.slice(-8), client]);
    assert.ok((await listing()).canSave);
    assert.equal(fs.readFileSync(tokensFile, 'utf8'), beforeRevoke);
    assert.equal((await post('/mcp', { jsonrpc: '2.0', id: 5, method: 'tools/list' }, false, token)).status, 401);
    await request('/.well-known/oauth-authorization-server');
    assert.ok(!signedInClients().includes(client) && signedInClients().includes(second));

    await runRemote(['stop']);
    await start;
    assert.equal(store.state().mode, 'LOCAL');
    await runRemote(['revoke', second]);
    assert.ok(!signedInClients().includes(second));
    assert.match(fs.readFileSync(provider === 'tailscale' ? tailscaleLog : log, 'utf8'),
      provider === 'tailscale' ? /stopped\nserve status --json\n$/ : /stopped\n$/);
    assert.equal(await runRemote(['doctor']), 2);
    const closingWatch = watch(store, { print: () => {} });
    process.emit('SIGINT');
    await closingWatch;
  } finally {
    Date.now = realNow;
    console.log = print;
    monitor.abort();
    await watching;
    if (store.state().mode !== 'LOCAL') await runRemote(['stop']);
    await start;
  }
}

// Private remote over the fake Tailscale Funnel: the Funnel child ends, spar remote keeps running and restarts it.
async function funnelRestartSession() {
  const { tailscaleLog } = require('./fakes/remote-runtime');
  const { runRemote } = require('../lib/remote/cli');
  const { storage } = require('../lib/remote/state');
  const store = storage();
  const statusFile = path.join(os.homedir(), 'tailscale-status');
  const goodStatus = fs.readFileSync(statusFile, 'utf8');
  const lines = [];
  const print = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  const start = runRemote(['start', '--private']);
  start.catch(() => {});
  const until = async (what, check) => {
    for (let tries = 0; tries < 400; tries++) {
      if (await check()) return;
      await delay(20);
    }
    throw new Error('Timed out waiting for ' + what + '. Log: ' + lines.join(' | '));
  };
  const local = () => fetch('http://127.0.0.1:8787/.well-known/oauth-authorization-server').then(r => r.status, () => 0);
  const status = async () => {
    const before = console.log;
    const out = [];
    console.log = line => out.push(line);
    try { await runRemote(['status']); } finally { console.log = before; }
    return JSON.parse(out.join('\n'));
  };
  try {
    await until('the first Funnel', () => store.state().tunnel === 'up');
    assert.equal((await status()).tunnel, 'up');
    assert.equal(global.fakeFunnel.exit(), true);
    await until('restarting', () => store.state().tunnel === 'restarting');
    // The local server keeps answering while the Funnel is gone.
    assert.equal(await local(), 200);
    assert.equal(store.state().mode, 'PRIVATE');
    await until('the Funnel to return', () => store.state().tunnel === 'up');
    let shown = await status();
    assert.deepEqual([shown.running, shown.tunnel, shown.tunnel_restarts, shown.tunnel_down_since, shown.next_tunnel_retry_at],
      [true, 'up', 1, null, null]);
    assert.equal(await local(), 200);
    assert.equal(lines.filter(line => /Tailscale Funnel stopped; restarting \(attempt 1, next try in 1 s\)/.test(line)).length, 1);
    assert.equal(lines.filter(line => /Tailscale Funnel is back\./.test(line)).length, 1);

    // Signed out at restart time: a failed attempt, retried, and nothing that changes settings runs.
    fs.writeFileSync(statusFile, JSON.stringify({ BackendState: 'NeedsLogin' }));
    assert.equal(global.fakeFunnel.exit(), true);
    await until('a second attempt', () => lines.some(line => /\(attempt 2, next try in 2 s\)/.test(line)));
    await until('down', () => store.state().tunnel === 'down' && store.state().next_tunnel_retry_at);
    shown = await status();
    assert.equal(shown.tunnel, 'down');
    assert.equal(shown.tunnel_restarts, 1);
    assert.match(shown.tunnel_down_since, /^\d{4}-\d\d-\d\dT/);
    assert.match(shown.next_tunnel_retry_at, /^\d{4}-\d\d-\d\dT/);
    assert.equal(await local(), 200);
    fs.writeFileSync(statusFile, goodStatus);
    await until('the Funnel to return again', () => store.state().tunnel === 'up');
    assert.equal((await status()).tunnel_restarts, 2);
    const calls = fs.readFileSync(tailscaleLog, 'utf8').trim().split('\n');
    const read = /^(?:funnel --help|status --json|serve status --json|funnel --bg=false --https=443 http:\/\/127\.0\.0\.1:8787|stopped|crashed)$/;
    assert.deepEqual(calls.filter(call => !read.test(call)), []);
    assert.equal(lines.filter(line => /Tailscale Funnel stopped; restarting/.test(line)).length, 3);

    // A deliberate stop ends the Funnel and tries nothing more.
    const spawns = () => fs.readFileSync(tailscaleLog, 'utf8').match(/^funnel --bg=false/gm).length;
    const before = spawns();
    await runRemote(['stop']);
    await start;
    await delay(1300);
    assert.equal(spawns(), before);
    assert.equal(lines.filter(line => /Tailscale Funnel stopped; restarting/.test(line)).length, 3);
    assert.equal(store.state().mode, 'LOCAL');
  } finally {
    console.log = print;
    if (store.state().mode !== 'LOCAL') await runRemote(['stop']);
    await start.catch(() => {});
  }
}

// The restart schedule, with a fake clock and sleep. No process starts.
async function testSupervisor() {
  const { superviseTunnel } = require('../lib/remote/tunnel');
  const build = ({ launch, abort = new AbortController(), now = () => 0 }) => {
    const waits = [];
    const logs = [];
    const updates = [];
    const supervisor = superviseTunnel({
      label: 'Tailscale Funnel', launch, signal: abort.signal, log: line => logs.push(line), update: patch => updates.push(patch), now,
      sleep: async ms => { waits.push(ms); await delay(0); if (abort.signal.aborted) throw new Error('aborted'); }
    });
    return { supervisor, waits, logs, updates, abort };
  };
  // Always failing: the schedule, then 60 s for as long as it runs, and one line per attempt.
  const failing = new AbortController();
  let tries = 0;
  const bad = build({ abort: failing, launch: async () => { if (++tries === 8) failing.abort(); throw new Error('Start Tailscale and sign in to your tailnet yourself.'); } });
  bad.supervisor.started();
  bad.supervisor.exited();
  await bad.supervisor.idle();
  assert.deepEqual(bad.waits, [1000, 2000, 5000, 15_000, 30_000, 60_000, 60_000, 60_000]);
  assert.equal(bad.logs.length, 8);
  assert.match(bad.logs[2], /^spar remote: Tailscale Funnel stopped; restarting \(attempt 3, next try in 5 s\)\./);
  assert.match(bad.logs[3], /\(attempt 4, next try in 15 s\)\. Last problem: Start Tailscale/);
  const down = bad.updates.filter(u => u.tunnel === 'down').at(-1);
  assert.match(down.tunnel_down_since, /^1970-01-01T/);
  assert.equal(down.tunnel_restarts, 0);
  // A Funnel that stays up for 5 minutes resets the schedule. A quick flap does not.
  let clock = 0;
  const stable = new AbortController();
  const good = build({ abort: stable, now: () => clock, launch: async () => {} });
  good.supervisor.exited();
  await good.supervisor.idle();
  clock += 60_000;
  good.supervisor.exited();
  await good.supervisor.idle();
  clock += 5 * 60_000;
  good.supervisor.exited();
  await good.supervisor.idle();
  assert.deepEqual(good.waits, [1000, 2000, 1000]);
  assert.equal(good.updates.at(-1).tunnel_restarts, 3);
  assert.equal(good.updates.at(-1).tunnel, 'up');
  // A deliberate stop: nothing is attempted.
  const halted = new AbortController();
  let launched = 0;
  const idle = build({ abort: halted, launch: async () => { launched++; } });
  halted.abort();
  idle.supervisor.exited();
  await idle.supervisor.idle();
  assert.deepEqual([launched, idle.waits.length, idle.logs.length], [0, 0, 0]);
}

function testPrivate(ok = console.log) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-private-test-'));
  const root = path.join(home, '.spar', 'remote');
  const flags = process.execArgv.filter(flag => flag === '--experimental-sqlite');
  const fake = require.resolve('./fakes/remote-runtime');
  const bin = path.join(__dirname, '..', 'bin', 'spar.js');
  const hub = path.join(home, '.spar', 'hub');
  const env = { ...process.env, HOME: home, USERPROFILE: home, SPAR_HUB_DIR: hub,
    SPAR_REMOTE_SYNTHETIC_DIR: path.join(home, 'synthetic'), SPAR_REMOTE_PUBLIC_URL: 'https://ignored.invalid',
    TUNNEL_TOKEN: 'unused-fake', SPAR_CONNECTOR_OPENROUTER_API_KEY: '', SPAR_TEST_DISABLE_AUTO_PROBE: '1' };
  // Generous upper limit, only against a child that hangs for ever.
  const command = (input, ...args) => spawnSync(process.execPath, [...flags, '--require', fake, ...args],
    { env, input, encoding: 'utf8', timeout: 240_000 });
  const run = (input, ...args) => command(input, bin, 'remote', ...args);
  const pass = result => {
    assert.equal(result.status, 0, result.error?.message ?? result.stderr + result.stdout);
    return result.stdout;
  };
  const fail = (result, reason) => {
    assert.equal(result.status, 2, result.error?.message ?? result.stderr + result.stdout);
    assert.match(result.stderr, reason);
  };
  const log = path.join(home, 'cloudflared-log');
  const setup = path.join(root, 'private-setup.json');
  const config = path.join(root, 'cloudflared.yml');
  const dns = path.join(home, 'dns-record');
  const record = path.join(home, 'tunnel-record');
  try {
    pass(command('', '-e', `
      const { openHub, addProject } = require('./lib/hub/store');
      const db = openHub();
      addProject(db, 'Chosen', 'chosen instructions', undefined, undefined, 'chosen');
      addProject(db, 'Other', 'other instructions', undefined, undefined, 'other');
      db.prepare("INSERT INTO conversations VALUES ('other-chat', 'other', 'other title', '2026-01-01', '2026-01-01')").run();
      db.prepare("INSERT INTO conversations VALUES ('global-chat', NULL, 'global title', '2026-01-01', '2026-01-01')").run();
      const source = require('./lib/hub/store').addAccount(db, 'local', 'Test import');
      for (const id of ['global-chat', 'other-chat']) {
        db.prepare("INSERT INTO conversation_segments (id, conversation_id, provider_account_id, native_id, imported_from, created_at) VALUES (?, ?, ?, ?, 'test', '2026-01-01')")
          .run(id + '-segment', id, source, id);
        db.prepare("INSERT INTO messages (id, segment_id, native_id, position, role, content, created_at) VALUES (?, ?, 'm1', 0, 'user', 'Example question', '2026-01-01')")
          .run(id + '-message', id + '-segment');
      }
      require('node:assert/strict').equal(require('./lib/hub/quarantine').release(db, 'other-chat').released, 1);
      db.close();
    `));
    pass(command('', '-e', `
      const assert = require('node:assert/strict');
      const { openHub, addAccount } = require('./lib/hub/store');
      const { initialize, runScope } = require('./lib/hub/runs');
      const { changeRunGrant } = require('./lib/hub/run-owner');
      const db = openHub();
      try {
        initialize(db);
        addAccount(db, 'remote', 'scope-test', new Date().toISOString(), 'scope-test');
        assert.throws(() => changeRunGrant(db, 'grant', 'scope-test', 'chosen', runScope),
          /not selected/);
        assert.equal(db.prepare("SELECT 1 FROM connector_permissions WHERE account_id = 'scope-test'").get(), undefined);
      } finally { db.close(); }
    `));
    ok('Run grant writes require an explicit project scope');
    const noCloudflared = path.join(home, 'no-cloudflared');
    fs.writeFileSync(noCloudflared, '');
    fail(run('', 'setup'), /Install cloudflared/);
    fs.unlinkSync(noCloudflared);
    const busy = path.join(home, 'port-busy');
    fs.writeFileSync(busy, '');
    fail(run('', 'setup'), /Free the local port/);
    fs.unlinkSync(busy);
    const login = run('https://bad.example/path\n', 'setup');
    fail(login, /valid hostname/);
    fail(run('spar.trycloudflare.com\n', 'setup'), /stable hostname/);
    assert.match(login.stderr, /Fake login URL/);
    fs.writeFileSync(dns, 'unrelated.example.com');
    fail(run('spar.example.com\n', 'setup'), /conflicting DNS record/);
    assert.equal(fs.readFileSync(dns, 'utf8'), 'unrelated.example.com');
    fs.unlinkSync(dns);
    const differentName = path.join(home, 'different-dns-name');
    fs.writeFileSync(differentName, '');
    fail(run('\n', 'setup'), /Cloudflared routed a different hostname/);
    assert.equal(JSON.parse(fs.readFileSync(setup)).routed, undefined);
    assert.ok(!fs.existsSync(config));
    fs.unlinkSync(differentName);
    assert.equal(fs.readFileSync(dns, 'utf8'), 'spar.example.com.example.net');
    fs.unlinkSync(dns);
    assert.match(pass(run('\n', 'setup')), /No project selected/);
    fail(run('', 'start', '--private'), /setup is incomplete/);
    const guided = pass(run('1\n\n', 'setup'));
    assert.match(guided, /Synthetic HTTPS verification passed/);
    assert.match(guided, /Connector URL: https:\/\/spar.example.com\/mcp/);
    assert.match(guided, /Claude: Settings, Connectors, Add custom connector/);
    assert.match(guided, /ChatGPT: Plugins, \+, Add custom MCP server/);
    assert.match(guided, /spar remote approve <id>/);
    assert.equal(JSON.parse(fs.readFileSync(setup)).project, 'chosen');
    assert.equal(JSON.parse(fs.readFileSync(setup)).checkpointWrite, false);
    assert.doesNotMatch(fs.readFileSync(setup, 'utf8'), /synthetic-(?:cert|credential)-material/);
    assert.deepEqual(JSON.parse(fs.readFileSync(config)).ingress, [
      { hostname: 'spar.example.com', service: 'http://127.0.0.1:8787' }, { service: 'http_status:404' }
    ]);
    if (process.platform !== 'win32') assert.equal(fs.statSync(config).mode & 0o777, 0o600);
    pass(run('', 'setup'));
    const calls = fs.readFileSync(log, 'utf8');
    assert.equal(calls.match(/tunnel login/g).length, 1);
    assert.equal(calls.match(/ create /g).length, 1);
    assert.equal(calls.match(/ run$/gm).length, 1);
    assert.equal(calls.match(/ route dns /g).length, 3);
    assert.match(calls, /stopped/);
    ok('private setup checks prerequisites, refuses conflicting DNS, verifies HTTPS and resumes without repeating steps');

    const originalConfig = fs.readFileSync(config);
    fs.appendFileSync(config, '\n');
    fail(run('', 'start', '--private'), /config or tunnel credentials path changed/);
    fs.writeFileSync(config, originalConfig);
    const originalTunnel = fs.readFileSync(record);
    fs.writeFileSync(record, '[]');
    fail(run('', 'start', '--private'), /tunnel is missing or changed/);
    fs.writeFileSync(record, originalTunnel);
    fs.writeFileSync(noCloudflared, '');
    fail(run('', 'start', '--private'), /Install cloudflared/);
    fs.unlinkSync(noCloudflared);
    const session = pass(command('', __filename, '--session'));
    assert.match(session, /Private MCP listening at https:\/\/spar.example.com\/mcp/);
    assert.match(session, /DNS route to this tunnel is ready/);
    assert.match(session, /Local bridge needs attention/);
    ok('private start and stop supervise the tunnel, enforce owner approval and project scope, and produce content-free watch and doctor output');

    const unrelated = path.join(root, 'owner-file');
    fs.writeFileSync(unrelated, 'keep');
    assert.match(pass(run('no\n', 'reset')), /Reset cancelled/);
    assert.ok(fs.existsSync(setup));
    assert.match(pass(run('reset\n', 'reset', '--delete-tunnel')), /DNS records remain/);
    assert.ok(!fs.existsSync(setup) && !fs.existsSync(config) && !fs.existsSync(record));
    assert.equal(fs.readFileSync(dns, 'utf8'), 'spar.example.com');
    assert.equal(fs.readFileSync(unrelated, 'utf8'), 'keep');
    pass(run('', 'reset'));
    const withWrite = pass(run('spar.example.com\n1\nyes\n', 'setup'));
    assert.match(withWrite, /Checkpoint writing is allowed/);
    pass(command('', __filename, '--session', '--write'));
    // Reset deletes the cloudflared config only if it still holds exactly what SPAR wrote.
    fs.writeFileSync(config, 'tunnel: someone-else\n', { mode: 0o600 });
    assert.match(pass(run('reset\n', 'reset')), /did not write its current contents/);
    assert.equal(fs.readFileSync(config, 'utf8'), 'tunnel: someone-else\n');
    fs.rmSync(config);
    assert.ok(fs.existsSync(record), 'default reset preserves the Cloudflare tunnel');
    assert.equal(fs.readFileSync(dns, 'utf8'), 'spar.example.com');
    ok('private reset requires confirmation and preserves DNS and unrelated files');

    const tailscaleStatus = path.join(home, 'tailscale-status');
    const serve = path.join(home, 'serve-config');
    const hostname = 'spar.test-tailnet.ts.net';
    const caps = { https: [], funnel: [], 'https://tailscale.com/cap/funnel-ports?ports=443,8443,10000': [] };
    const status = { BackendState: 'Running', Self: { DNSName: hostname + '.', CapMap: caps }, CertDomains: [hostname] };
    const writeStatus = value => fs.writeFileSync(tailscaleStatus, JSON.stringify(value));
    const noTailscale = path.join(home, 'no-tailscale');
    fs.writeFileSync(noTailscale, '');
    fail(run('', 'setup', '--tailscale'), /Install the official Tailscale CLI/);
    fs.unlinkSync(noTailscale);
    writeStatus({ BackendState: 'NeedsLogin' });
    fail(run('', 'setup', '--tailscale'), /sign in to your tailnet/);
    writeStatus({ ...status, CertDomains: [] });
    fail(run('', 'setup', '--tailscale'), /HTTPS certificates are unavailable/);
    writeStatus({ ...status, Self: { ...status.Self, CapMap: { https: [] } } });
    fail(run('', 'setup', '--tailscale'), /grant the funnel node attribute/);
    writeStatus(status);
    const unrelatedRoutes = { TCP: { 8443: { TCPForward: '127.0.0.1:8080' } } };
    fs.writeFileSync(serve, JSON.stringify(unrelatedRoutes));
    fs.writeFileSync(path.join(home, 'stubborn-funnel'), '');
    const funnelSetup = pass(run('1\n\n', 'setup', '--tailscale'));
    assert.match(fs.readFileSync(path.join(home, 'tailscale-log'), 'utf8'), /stopped\nserve status --json/);
    fs.unlinkSync(path.join(home, 'stubborn-funnel'));
    assert.match(funnelSetup, /Synthetic HTTPS verification passed/);
    assert.match(funnelSetup, /One project selected/);
    assert.ok(!fs.existsSync(config));
    fail(run('', 'setup', '--tailscale', '--all-projects'), /reset first/);
    const conflict = { Foreground: { other: { Web: {
      [hostname + ':8443']: { Handlers: { '/': { Proxy: 'http://127.0.0.1:8787' } } }
    } } } };
    fs.writeFileSync(serve, JSON.stringify(conflict));
    fail(run('', 'start', '--private'), /already uses HTTPS port 443 or local port 8787/);
    fs.writeFileSync(serve, JSON.stringify({ TCP: { 443: { HTTPS: true } } }));
    fail(run('', 'start', '--private'), /already uses HTTPS port 443/);
    fs.writeFileSync(serve, JSON.stringify(unrelatedRoutes));
    writeStatus({ ...status, Self: { DNSName: 'renamed.test-tailnet.ts.net.' } });
    fail(run('', 'start', '--private'), /DNS name changed/);
    writeStatus(status);
    const single = pass(command('', __filename, '--session'));
    assert.match(single, /Tailscale Funnel is ready/);
    assert.match(single, /Private MCP listening at https:\/\/spar.test-tailnet.ts.net\/mcp/);
    fail(run('reset\n', 'reset', '--delete-tunnel'), /foreground session/);
    pass(run('reset\n', 'reset'));
    assert.deepEqual(JSON.parse(fs.readFileSync(serve)), unrelatedRoutes);
    assert.ok(fs.existsSync(record), 'Funnel reset preserves the unrelated Cloudflare tunnel');
    const all = pass(run('\n', 'setup', '--tailscale', '--all-projects'));
    assert.match(all, /All projects and global history selected/);
    const allSession = pass(command('', __filename, '--session'));
    assert.match(allSession, /Global history access granted/);
    ok('ChatGPT, Claude and phone share the remote bridge /mcp response with plain loop and burst deadlines');
    ok('Private OAuth authenticates Basic and POST clients without persisting or logging their secrets');
    const funnelCalls = fs.readFileSync(path.join(home, 'tailscale-log'), 'utf8');
    assert.equal(funnelCalls.match(/^funnel --bg=false/gm).length, 4);
    assert.equal(funnelCalls.match(/^stopped$/gm).length, 4);
    assert.doesNotMatch(funnelCalls, /(?:reset| off| login)/);
    pass(command('', __filename, '--supervisor'));
    pass(command('', __filename, '--funnel-restart-session'));
    ok('a Funnel that exits is restarted with backoff while the local server keeps running, and a failed check is retried');
    const quick = pass(command('', __filename, '--runs-session'));
    assert.match(quick, /https:\/\/test-connector.trycloudflare.com\/mcp/);
    assert.match(quick, /Runs-only loopback bridge is ready\.\nQuick tunnel and OAuth discovery is ready\./);
    ok('Remote images enforce opt-in, fresh quota permissions, preview platform, separate polling and CLI version checks');
    ok('Quick tunnel runs use local OAuth approval, explicit grants and no hub read tools');
    ok('Runs mode masks internal errors, keeps refusals written for the app, refuses Codex and Gemini, and passes the doctor');
    // Reset removes the approved runs-only connections, with a private setup and without one.
    const runsClients = path.join(root, 'runs-clients.json');
    assert.ok(fs.existsSync(runsClients));
    pass(run('reset\n', 'reset'));
    assert.ok(!fs.existsSync(runsClients) && !fs.existsSync(setup));
    assert.match(pass(run('', 'reset')), /No private setup to reset/);
    pass(command('', __filename, '--runs-session'));
    assert.ok(fs.existsSync(runsClients));
    assert.match(pass(run('reset\n', 'reset')), /Runs-only connections removed/);
    assert.ok(!fs.existsSync(runsClients));
    ok('remote reset removes approved runs-only connections');
    const script = (source, ...args) => spawnSync(process.execPath, [...flags, '-e', source, ...args],
      { cwd: path.join(__dirname, '..'), env, input: 'reset\n', encoding: 'utf8', timeout: 20_000 });
    // A private setup finished while reset waited for the owner's answer. The owner agreed to remove
    // the runs-only connections, so the new setup stays.
    const raced = script(`
      const fs = require('node:fs');
      const path = require('node:path');
      const { storage } = require('./lib/remote/state');
      const { reset } = require('./lib/remote/tunnel');
      const store = storage();
      const root = path.join(require('node:os').homedir(), '.spar', 'remote');
      const created = path.join(root, 'private-setup.json');
      fs.writeFileSync(path.join(root, 'runs-clients.json'), '[]', { mode: 0o600 });
      const read = store.setup;
      let first = true;
      store.setup = () => {
        const found = read();
        if (first) fs.writeFileSync(created, '{"port":8787}', { mode: 0o600 });
        first = false;
        return found;
      };
      reset(store, false, () => false).then(() => process.exit(fs.existsSync(created) ? 4 : 6), error => {
        if (!/Private setup changed/.test(error.message)) { console.error(error); process.exit(5); }
        if (!fs.existsSync(created)) process.exit(6);
      });
    `);
    fs.rmSync(setup, { force: true });
    fs.rmSync(runsClients, { force: true });
    // A tunnel that cannot start says so. It is not reported as a tunnel that exited.
    const unstarted = script(`
      const cp = require('node:child_process');
      const spawn = cp.spawn;
      cp.spawn = (file, args, options) => spawn(require('node:path').join(process.argv[1], 'missing-tunnel-binary'), [], options);
      const { launchTunnel } = require('./lib/remote/tunnel');
      let exited = false;
      launchTunnel({ tunnelFile: 'unused' }, { hostname: 'spar.example.com', port: 8787 }, () => { exited = true; }).then(() => process.exit(4), error => {
        if (!error.message.startsWith('Could not start the tunnel')) { console.error(error); process.exit(5); }
        setImmediate(() => process.exit(exited ? 6 : 0));
      });
    `, home);
    // A quick tunnel asked to start after the stop starts no cloudflared at all.
    const stopped = script(`
      const cp = require('node:child_process');
      const { EventEmitter } = require('node:events');
      const { Readable } = require('node:stream');
      let spawned = false;
      cp.spawn = () => {
        spawned = true;
        const child = Object.assign(new EventEmitter(), { exitCode: null, stderr: Readable.from([]) });
        child.kill = () => { queueMicrotask(() => child.emit('close')); return true; };
        return child;
      };
      const { launchQuick } = require('./lib/remote/tunnel');
      const stop = new AbortController();
      stop.abort();
      launchQuick('http://127.0.0.1:1', () => {}, stop.signal).then(() => process.exit(4), error => {
        if (error.message !== 'Quick tunnel stopped.') { console.error(error); process.exit(5); }
        process.exit(spawned ? 6 : 0);
      });
    `);
    // Judged together, so one run shows each of the three that fails. 0 is a pass.
    assert.deepEqual({ reset: raced.status, unstarted: unstarted.status, stopped: stopped.status }, { reset: 0, unstarted: 0, stopped: 0 },
      raced.stderr + unstarted.stderr + stopped.stderr);
    ok('reset of runs-only connections leaves a private setup created while it waited');
    ok('a tunnel that cannot start is reported as such, and a stopped quick tunnel starts no cloudflared');
    // A cloudflared that cannot be started reports 'error' and may never report 'close'.
    const missing = script(`
      const cp = require('node:child_process');
      const { EventEmitter } = require('node:events');
      const { Readable } = require('node:stream');
      cp.spawn = () => {
        const child = Object.assign(new EventEmitter(), { exitCode: null, stderr: Readable.from([]), kill: () => false });
        queueMicrotask(() => child.emit('error', Object.assign(new Error('spawn cloudflared ENOENT'), { code: 'ENOENT' })));
        return child;
      };
      const { launchQuick } = require('./lib/remote/tunnel');
      const hung = setTimeout(() => { console.error('launchQuick did not return'); process.exit(3); }, 4000);
      launchQuick('http://127.0.0.1:1', () => {}, new AbortController().signal).then(() => process.exit(4), error => {
        clearTimeout(hung);
        if (error.message !== 'Could not start cloudflared.') { console.error(error); process.exit(5); }
      });
    `);
    assert.equal(missing.status, 0, missing.stderr);
    ok('a quick tunnel that cannot start cloudflared fails at once instead of waiting for a close event');
    if (process.platform !== 'win32') {
      // A real process group: the leader exits on SIGTERM while a descendant ignores it.
      const pidFile = path.join(home, 'descendant-pid');
      const grouped = script(`
        const cp = require('node:child_process');
        const fs = require('node:fs');
        const { setTimeout: delay } = require('node:timers/promises');
        const realSpawn = cp.spawn;
        const pidFile = process.argv[1];
        cp.spawn = (file, args, options) => realSpawn('/bin/sh', ['-c', '(trap "" TERM; sleep 30) & echo $! > "$0"; wait', pidFile], options);
        const funnel = require('./lib/remote/funnel');
        funnel.inspect = async () => ({ file: 'tailscale' });
        funnel.checkFree = async () => {};
        const { launchTunnel } = require('./lib/remote/tunnel');
        (async () => {
          const close = await launchTunnel({}, { provider: 'tailscale', hostname: 'spar.test-tailnet.ts.net', port: 8787 }, () => {});
          let pid;
          for (let tries = 0; tries < 200 && !pid; tries++) {
            try { pid = Number(fs.readFileSync(pidFile, 'utf8')); } catch { /* not written yet */ }
            if (!pid) await delay(10);
          }
          if (!pid) throw new Error('The descendant did not start.');
          process.kill(pid, 0);
          await close();
          for (let tries = 0; tries < 200; tries++) {
            try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') return; throw error; }
            await delay(10);
          }
          throw new Error('The descendant outlived the tunnel.');
        })().catch(error => { console.error(error); process.exit(1); });
      `, pidFile);
      assert.equal(grouped.status, 0, grouped.stderr);
      ok('Funnel teardown signals the real process group, so a descendant that ignores SIGTERM ends too');
    }
    ok('Funnel preflight, conflict checks, foreground cleanup, private OAuth, project and global grants');

  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}

if (require.main === module) {
  if (['--session', '--runs-session'].includes(process.argv[2])) privateSession(process.argv.includes('--write'), process.argv.includes('--runs-session')).catch(error => { console.error(error); process.exitCode = 1; });
  else if (process.argv[2] === '--supervisor') testSupervisor().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
  else if (process.argv[2] === '--funnel-restart-session') funnelRestartSession().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
  else testPrivate();
}
module.exports = testPrivate;
