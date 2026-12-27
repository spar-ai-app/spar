'use strict';
let sqlite; try { sqlite = require('node:sqlite'); } catch { sqlite = null; }
if (!sqlite) { console.log('skipped: this Node has no node:sqlite'); process.exit(0); }

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

function sha256hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

if (!process.env.SPAR_LINE_HUB) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-line-hub-'));
  fs.mkdirSync(path.join(home, '.spar'), { recursive: true, mode: 0o700 });
  fs.chmodSync(home, 0o700);
  fs.chmodSync(path.join(home, '.spar'), 0o700);
  try {
    const result = spawnSync(process.execPath, ['--no-warnings', __filename], {
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        SPAR_HUB_DIR: path.join(home, 'hub'),
        SPAR_TEST_DISABLE_API_KEYCHAIN: '1',
        SPAR_QUEUE_CLASS: 'feeder',
        SPAR_LINE_HUB: '1'
      },
      encoding: 'utf8',
      timeout: 60000
    });
    assert.equal(result.status, 0, (result.stdout || '') + (result.stderr || ''));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
  console.log('ok local-line-hub');
  process.exit(0);
}

async function main() {
  assert.ok(process.env.SPAR_HUB_DIR && process.env.SPAR_TEST_DISABLE_API_KEYCHAIN === '1');
  require('../fakes/local-cli');
  const local = require('../../lib/local-player');
  const makePlayer = local.makePlayer;
  local.makePlayer = alias => ({
    ...makePlayer(alias),
    reachable: () => ({ done: Promise.resolve(true), ok: true })
  });
  const { openHub, addProject, addAccount, grant } = require('../../lib/hub/store');
  const { initialize, runScope } = require('../../lib/hub/runs');
  const { createMcpHandler } = require('../../lib/remote/bridge');

  const home = process.env.HOME || process.env.USERPROFILE;
  assert.ok(home);
  let server = null;
  let db = null;
  let ticketPath = null;
  try {
    const opened = openHub(process.env.SPAR_HUB_DIR);
    db = opened && opened.db ? opened.db : opened;
    initialize(db);

    let postRequests = 0;
    server = http.createServer((request, response) => {
      if (request.method === 'POST') {
        postRequests += 1;
      }
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address.port === 'number');
    const url = 'http://127.0.0.1:' + address.port;

    require('../../lib/api-keys').add('local', 'qwen', 'fixture-local-key', {
      url: url, model: 'fixture-qwen', displayName: 'Qwen', contextTokens: 8192, auto: false
    });
    const project = addProject(db, 'Lake');
    db.exec('CREATE TABLE remote_checkpoint_grants (account_id TEXT, project_id TEXT)');

    function app(label) {
      const id = addAccount(db, 'remote', label);
      grant(db, id, project);
      db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(id, project, runScope);
      const client = { id: id, approved: true, last_used: new Date().toISOString() };
      const bridge = mode => createMcpHandler({ activation: { mode: mode }, db: db, checkPrivate() {}, checkRuns() {},
        store: { state: () => ({ mode: mode }), config: () => ({ clients: [client] }), audit() {} } });
      const runs = bridge('RUNS');
      const history = bridge('PRIVATE');
      return async (name, args, archive = false) => {
        const handler = archive || ['get_conversation', 'search_history'].includes(name) ? history : runs;
        const raw = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: 'spar_' + name, arguments: args } });
        const send = (status, body) => {
          assert.equal(status, 200);
          return JSON.parse(body).result;
        };
        const response = handler.handle(client, raw, {}, send, undefined, undefined, undefined, undefined, () => ({}));
        const result = response.afterLock ? await response.afterLock() : response;
        const text = result.content[0].text;
        return result.isError ? { error: text } : JSON.parse(text);
      };
    }

    const first = app('Phone');

    const base = local.endpoint(url).base;
    const slotDir = path.join(home, '.spar', 'api-keys', 'local-slots', sha256hex(base));
    fs.mkdirSync(slotDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(slotDir, 0o700);
    const token = randomUUID();
    const ticketFile = '1-' + token + '.json';
    ticketPath = path.join(slotDir, ticketFile);
    fs.writeFileSync(ticketPath, JSON.stringify({
      pid: process.pid,
      boot: Date.now() - os.uptime() * 1000,
      host_hash: sha256hex(os.hostname()),
      token: token,
      acquired_at: Date.now(),
      heartbeat_at: Date.now(),
      queue_class: 'person',
      queued_at: Date.now()
    }), { mode: 0o600 });

    function readTickets() {
      let names = [];
      try {
        names = fs.readdirSync(slotDir);
      } catch {
        return [];
      }
      return names
        .filter(name => name.endsWith('.json'))
        .sort()
        .map(name => {
          try {
            return { file: name, ...JSON.parse(fs.readFileSync(path.join(slotDir, name), 'utf8')) };
          } catch {
            return null;
          }
        })
        .filter(Boolean);
    }

    async function waitFor(condition, timeoutMs, message) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() <= deadline) {
        const value = condition();
        if (value) {
          return value;
        }
        await delay(50);
      }
      assert.fail(message);
    }

    for (const mode of ['relay', 'fast']) {
      const args = { project: project, players: ['qwen'], task: 'Name a lake', recall: false };
      if (mode === 'fast') {
        args.mode = 'fast';
      }
      const plan = await first('plan_run', args);
      assert.equal(plan.error, undefined, mode + ' ' + JSON.stringify(plan));
      const started = await first('start_run', { plan_id: plan.plan_id, wait_seconds: 0, progress: false });
      assert.equal(started.error, undefined, JSON.stringify(started));
      assert.ok(started.run_id);
      const run_id = started.run_id;

      const second = await waitFor(() => {
        return readTickets().find(ticket => ticket.file !== ticketFile) || null;
      }, 10000, 'second ticket did not appear in time');
      assert.equal(second.queue_class, 'person', JSON.stringify(second));

      await new Promise(resolve => setTimeout(resolve, 100));

      const cancelled = await first('cancel_run', { run_id: run_id });
      assert.equal(cancelled.error, undefined, JSON.stringify(cancelled));

      const row = await waitFor(() => {
        const found = db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(run_id);
        if (!found) {
          return null;
        }
        try {
          return JSON.parse(found.raw_json).ended_at ? found : null;
        } catch {
          return null;
        }
      }, 20000, 'run did not end in time');
      const parsed = JSON.parse(row.raw_json);
      assert.ok(parsed.ended_at);
      assert.ok(JSON.stringify(row.raw_json).includes('The turn was stopped while waiting: another order on this computer is using Qwen, waited '));

      const remaining = await waitFor(() => {
        const tickets = readTickets();
        return tickets.length === 1 && tickets[0].file === ticketFile ? tickets : null;
      }, 5000, 'only the hand-made ticket should remain');
      assert.deepEqual(remaining.map(ticket => ticket.file), [ticketFile]);
    }

    assert.equal(postRequests, 0);
  } finally {
    if (server) {
      try {
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
      } catch {}
      try {
        server.close();
      } catch {}
    }
    if (db && typeof db.close === 'function') {
      try {
        db.close();
      } catch {}
    }
    if (ticketPath) {
      try {
        fs.rmSync(ticketPath, { force: true });
      } catch {}
    }
  }
  process.exit(0);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
