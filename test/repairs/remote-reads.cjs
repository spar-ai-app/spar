'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

// The busy probes request one project while both slots are occupied. Give the
// real queue its own deadline so a stall cannot consume the bridge's 40 ms margin.
function limitQueueProbe() {
  const search = require('../../lib/hub/search-process');
  const apart = search.apart;
  search.apart = (db, job, options) => {
    if (job.name === 'spar_list_projects' && job.args.limit === 1) {
      options = { ...options, deadline: Math.min(options.deadline, performance.now() + 1000) };
    }
    return apart(db, job, options);
  };
  return () => { search.apart = apart; };
}

if (!require('node:worker_threads').isMainThread) {
  // The child watchdog inherits preloads.
} else if (module.isPreloading && process.env.SPAR_REMOTE_WORKER === '1') {
  limitQueueProbe();
  require('../../lib/hub/search-process').settings.execArgv = ['--require', __filename];
} else if (module.isPreloading && fs.existsSync(path.join(os.homedir(), 'counts'))) {
  const checks = require('../../lib/remote/read-check');
  const capture = checks.capture;
  checks.capture = (...args) => {
    fs.appendFileSync(path.join(os.homedir(), 'counts'), (args[4].witnesses?.length ?? 0) + '\n');
    return capture(...args);
  };
} else if (module.isPreloading && fs.existsSync(path.join(os.homedir(), 'trace'))) {
  fs.appendFileSync(path.join(os.homedir(), 'trace'), 'x');
} else if (module.isPreloading) {
  // Hold a complete answer in the child, before the parent can see it.
  const send = process.send;
  process.send = function (...args) {
    const gate = path.join(os.homedir(), String(process.pid));
    // Windows soon gives a new process the number of an old one, whose gate would still be open.
    fs.rmSync(gate, { force: true });
    fs.writeFileSync(gate + '.tmp', args[0]?.result?.result?.as_of ?? '');
    fs.renameSync(gate + '.tmp', gate + '.ready');
    while (!fs.existsSync(gate)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    return send.apply(this, args);
  };
}

module.exports = function run(test) {
  if (!require('../../lib/hub/store').sqlite()) return console.log('SKIP remote reads require node:sqlite');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spar-reads-')));
  process.env.HOME = process.env.USERPROFILE = root;
  delete process.env.SPAR_REMOTE_SYNTHETIC_DIR;
  delete process.env.SPAR_PLAYER;
  process.env.SPAR_HUB_DIR = path.join(root, 'hub');
  main(root, test).finally(() => fs.rmSync(root, { recursive: true, force: true }));
};

async function main(root, test) {
  const { addAccount, grant } = require('../../lib/hub/store');
  const { createMcpHandler } = require('../../lib/remote/bridge');
  const { settings, busy } = require('../../lib/hub/search-process');
  const storage = require('../../lib/remote/state').storage();
  storage.init();
  const dir = storage.syntheticLocation();
  const { db, identity } = storage.openSynthetic(dir, true);
  require('../../lib/hub/runs').initialize(db);
  const project = 'fake-orchard';
  const conversation = project + '-chat';
  const quarantine = require('../../lib/hub/quarantine');
  quarantine.release(db, conversation);
  const clients = ['Lake', 'Hill', 'Bay'].map((label, index) => {
    const id = addAccount(db, 'remote', label, undefined, 'spar_client_' + String(index).repeat(48));
    grant(db, id, project);
    return { id, approved: true, last_used: new Date().toISOString() };
  });
  const activation = { mode: 'SYNTHETIC' };
  let locked = false;
  const held = () => locked;
  const store = {
    state: () => activation, config: () => ({ clients }), checkSynthetic() {}, saveConfig() {},
    lock(work) {
      assert.ok(!held());
      locked = true;
      try { return work(); } finally { locked = false; }
    },
    audit() { assert.ok(held()); }
  };
  const handler = createMcpHandler({ db, activation, store, checkPrivate() {} });
  async function call(name, args = {}, index = 0, signal) {
    const method = name === 'ping' ? name : 'tools/call';
    const raw = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { name: 'spar_' + name, arguments: args } });
    const pending = store.lock(() => handler.handle(clients[index], raw, store.config(),
      (status, body) => JSON.parse(body).result, (status, body) => body.result, signal, performance.now(), undefined, () => ({})));
    return pending.afterLock ? pending.afterLock() : pending;
  }
  const gated = () => { settings.execArgv = ['--require', __filename]; };
  const ready = async () => {
    for (let i = 0; i < 300; i++) {
      const file = fs.readdirSync(root).find(name => name.endsWith('.ready'));
      if (file) {
        snapshot = fs.readFileSync(path.join(root, file), 'utf8');
        fs.unlinkSync(path.join(root, file));
        return parseInt(file, 10);
      }
      await delay(10);
    }
    assert.fail('No read child reached the gate');
  };
  const release = pid => fs.writeFileSync(path.join(root, String(pid)), '');
  const text = result => result.content[0].text;
  const success = result => { assert.ok(!result.isError, text(result)); return JSON.parse(text(result)); };
  let snapshot;
  const race = async (name, args, change) => {
    gated();
    const answer = call(name, args);
    const pid = await ready();
    try { change(); } finally {
      settings.execArgv = [];
      release(pid);
    }
    return answer;
  };
  const refuse = async (name, change, args = {}) => {
    const result = await race(name, args, change);
    assert.equal(result.isError, true, name);
    assert.equal(text(result), require('../../lib/hub/search-process').changed, name);
  };
  const changed = async (name, change, args = {}) => {
    await refuse(name, change, args);
    return success(await call(name, args));
  };
  // Advance only the parent's clock, after the delivery budget has been set.
  async function slowDelivery(name) {
    const checks = require('../../lib/remote/read-check');
    const { performance } = require('node:perf_hooks');
    const digest = checks.digestSteps;
    const now = performance.now.bind(performance);
    checks.digestSteps = (...args) => {
      if (held()) Object.defineProperty(performance, 'now', { configurable: true, value: () => now() + 260 });
      return digest(...args);
    };
    try { return await call(name); }
    finally {
      delete performance.now;
      checks.digestSteps = digest;
    }
  }
  function duringWrites(other, cases) {
    let position = 0;
    const append = other.prepare(`INSERT INTO messages (id, segment_id, position, role, content, created_at)
      VALUES (?, ?, ?, 'user', 'Lake', datetime('now'))`);
    const publish = other.prepare("INSERT INTO history_trust VALUES (?, 'synthetic', 'released')");
    const update = other.prepare("UPDATE provider_accounts SET label = ? WHERE id = ?");
    return async function during(name, change, retry = false) {
      gated();
      const args = name === 'search_history' ? { query: 'orchard' } : cases[name];
      const answer = call(name, args);
      const child = await ready();
      let writes = 0, done;
      const sixWrites = () => new Promise(resolve => { writes = 6; done = resolve; });
      const timer = setInterval(() => {
        position++;
        for (const key of ['orchard', 'harbor']) {
          append.run(key + position, 'fake-' + key + '-segment', position);
          if (!change) publish.run(key + position);
        }
        update.run('Hill ' + position, clients[1].id);
        if (--writes === 0) done();
      }, 50);
      try {
        await sixWrites();
        change?.();
        await sixWrites();
        if (retry) settings.execArgv = [];
        release(child);
        return await answer;
      } finally { clearInterval(timer); }
    };
  }
  function setupFiles() {
    const folder = path.join(root, 'notes');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'lake.txt'), 'Orchard notes');
    const files = require('../../lib/hub/files');
    files.addFolder(db, project, folder);
    files.scanFiles(db, project);
    const account = db.prepare('SELECT * FROM provider_accounts WHERE id = ?').get(clients[0].id);
    const tools = require('../../lib/hub/mcp-tools').createTools(db, account, { remote: true, allowGlobalHistory: false });
    const cases = {
      health: {}, enterprise_context: {}, list_conversations: {}, get_conversation: { conversation }, get_messages: { conversation },
      resume_context: { project, budget_chars: 12000 }, list_projects: {}, get_project: { project },
      get_memory: { memory_id: project + '-memory' }, search_memory: { query: 'orchard' },
      get_working_state: { project }, get_checkpoint: { project }, list_project_files: { project },
      search_project_files: { query: 'orchard' }, read_project_file: { project, relative_path: 'lake.txt' }
    };
    const file = db.prepare('PRAGMA database_list').get().file;
    return { account, cases, tools, file };
  }
  try {
    await test({ root, db, call, limitQueueProbe, slowDelivery, ready, gated, release, text, success, race, refuse, changed, setupFiles, duringWrites, grant, project,
      conversation, clients, activation, quarantine, settings, busy, store, storage, dir, identity,
      held, snapshot: () => snapshot, preload: __filename });
  } finally { db.close(); }
}
