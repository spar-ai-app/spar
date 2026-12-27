'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { createInterface } = require('node:readline');
const { ANSWER_GUIDANCE, CODING_REQUIREMENTS } = require('../lib/prompts');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { openHub, addAccount, addProject, grant, transaction } = require('../lib/hub/store');
const { initialize, runScope, historyScope, setRunsEverywhere, chatsProject } = require('../lib/hub/runs');

module.exports = async function testRuns(ok) {
  const { recallMode } = require('../lib/hub/recall');
  // The steering rule (docs/DESIGN.md, "Recall steering"), one row per phrase.
  const steering = [
    // A negation and a memory noun in one paragraph, in any order: off.
    ['You cannot use my memory', 'off'],
    ['Do not, under any circumstances, use my memory', 'off'],
    ["don't use my memory this time", 'off'],
    ['never, ever use my memory', 'off'],
    ['Nobody should check my history', 'off'],
    ['Skip it, nor check my history', 'off'],
    ['without using my memories', 'off'],
    ["You shouldn't use my memory", 'off'],
    ['won’t check my history', 'off'],
    ["isn't my memory needed here? fine", 'off'],
    ['rather than use my memory', 'off'],
    ['instead of my memory', 'off'],
    ["I don't want you to go and use my memory", 'off'],
    ["don't consult my previous conversations", 'off'],
    ["don't pull from my past chats", 'off'],
    ['ignore my memory and summarize this', 'off'],
    ['Do not search my archive', 'off'],
    ['no memory\nReview this', 'off'],
    ['disable recall', 'off'],
    ['turn off recall', 'off'],
    ['stop using my history', 'off'],
    ['Use my memory, but never check my history', 'off'],
    ['Not urgent, but use my memory', 'off'],
    ["Use my memory and don't hold back", 'off'],
    // Review: a line break is a space, so wrapped and bulleted opt-outs are off.
    ["don't\nuse my memory", 'off'],
    ['Do not:\n- use my memory', 'off'],
    // Review: full stops inside the sentence do not split it.
    ['Do not, e.g. to save time, use my memory', 'off'],
    ["Don't, per README.md, use my memory", 'off'],
    ['Use my memory to find the vendor. Do not use my history.', 'off'],
    // Review: any n't word and the added negations.
    ["You weren't supposed to use my memory", 'off'],
    ['None of you should check my history', 'off'],
    ['It is forbidden to use my memory', 'off'],
    ['Using my memory is prohibited', 'off'],
    ['Neither check my history nor guess', 'off'],
    ['Avoid my past chats', 'off'],
    // Review: negation after the noun, singular nouns, "recall" and a preposition before a technical noun.
    ['My history must not be used', 'off'],
    ['Use my memory? No.', 'off'],
    ["don't use my past chat", 'off'],
    ['skip the previous conversation', 'off'],
    ['No recall please', 'off'],
    ['without recall', 'off'],
    ["don't use my memory for the file review", 'off'],
    // Review round 5: apostrophe-less contractions, more negations and inflections are off, never deep.
    ['dont use my memory', 'off'],
    ['cant check my history', 'off'],
    ['shouldnt use my memory', 'off'],
    ['wont use my memory', 'off'],
    ['I forbid you to use my memory', 'off'],
    ['Policy prohibits you to use my memory', 'off'],
    ['Nothing should check my history', 'off'],
    ['Use my memory? Nope.', 'off'],
    ['Use my memory? Nah.', 'off'],
    ['I refuse to let you use my memory', 'off'],
    ['Disallow any agent to use my memory', 'off'],
    ['Recall off. Answer this.', 'off'],
    ['Memory: off', 'off'],
    ['History: off', 'off'],
    ['Memory is disabled', 'off'],
    ['Recall is turned off', 'off'],
    ['Skipping my history', 'off'],
    ['Ignoring my memory', 'off'],
    ['Avoiding my history', 'off'],
    ['Disregard my memory', 'off'],
    ['Forget my history', 'off'],
    ['Exclude my memory', 'off'],
    ['Leave out my history', 'off'],
    ['Answer w/o my memory', 'off'],
    ["Don't use my chats", 'off'],
    ["Don't use my conversations", 'off'],
    ["Don't use prior chats", 'off'],
    ["Don't use earlier conversations", 'off'],
    ["Don't use my checkpoint", 'off'],
    ["Don't use past messages", 'off'],
    ["Don't read my memory file", 'off'],
    ["Don't use my history logs", 'off'],
    // Review round 5: the whole task counts, with no window, paragraph or line split.
    ['x'.repeat(600) + "don't " + 'use my memory' + ' '.repeat(587), 'off'],
    ['x'.repeat(650) + "\n\ndon't use my memory\n\n" + 'x'.repeat(650), 'off'],
    ['Do not:\n\n- use my memory\n- check my history', 'off'],
    ["Please don't do any of the following:\n\nUse my memory.", 'off'],
    ["Don't use my memory\nLimit your answer to 3 bullets.", 'off'],
    ["Don't use my history\nLog your assumptions.", 'off'],
    ['No memory\nFile this under draft.', 'off'],
    ['Avoid my history\nTable of tradeoffs:', 'off'],
    ['Use my memory.\n\n' + 'x'.repeat(1300) + "\n\nDon't check my history.", 'off'],
    ['x'.repeat(2000) + ' skip my memory ' + 'x'.repeat(2000), 'off'],
    // Fails closed: ordinary tasks that pair a negation with a memory noun are off, with the notice.
    ["I can't recall the name", 'off'],
    ['Users cannot see their order history', 'off'],
    ['the app does not free memory', 'off'],
    ['No memory leak in the product recall', 'off'],
    ['run without my memory limit', 'off'],
    ["Don't read the history file", 'off'],
    ["Don't open the history tab or the memory view", 'off'],
    ['Never grow the memory pool past the history table limit', 'off'],
    ['no memory\nleak', 'off'],
    ['no memory\rleak', 'off'],
    ["Don't use my team's chats", 'off'],
    ['In my app, there is no memory leak', 'off'],
    // A negation token directly before the memory noun always counts, even before a technical noun.
    ['no memory leak', 'off'],
    ['No memory leak in my app', 'off'],
    ['There is no memory pressure', 'off'],
    ['No memory usage, please', 'off'],
    ['Answer without history usage', 'off'],
    // Review round 6: more negations, acute and grave apostrophes and more memory nouns.
    ['Leave my history out of this', 'off'],
    ['Keep my memory out of this', 'off'],
    ['Please refrain from using my memory', 'off'],
    ['Quit using my history', 'off'],
    ['Stay away from my past chats', 'off'],
    ['Use my memory? Negative.', 'off'],
    ['don´t use my memory', 'off'],
    ['don`t use my memory', 'off'],
    ["Don't look at older chats", 'off'],
    ["Don't use our previous discussions", 'off'],
    ["Don't use the last conversation", 'off'],
    ["Don't use my discussions", 'off'],
    ["Don't read past threads", 'off'],
    ["Don't use prior sessions", 'off'],
    // A negation token anywhere means off, even before a technical noun: there is no technical exemption.
    ['Do not exceed the memory footprint', 'off'],
    ['Never raise the memory limit or the history bandwidth', 'off'],
    ['Fix the memory leak, do not ship it yet', 'off'],
    ['Leave the memory leak for later, but log out first', 'off'],
    ['Disable all memory usage', 'off'],
    ['Without any history usage, answer this', 'off'],
    ['Memory usage: off', 'off'],
    // Review 2A: retractions, more negations and more memory nouns are off.
    ['Use my memory, actually nevermind.', 'off'],
    ['Use my memory, actually never mind.', 'off'],
    ['Use my memory, wait, scratch that.', 'off'],
    ['Check my history? Cancel that.', 'off'],
    ['Set aside my history for this', 'off'],
    ['Put my memory aside', 'off'],
    ['Leave my history aside', 'off'],
    ['Bypass my memory for this question', 'off'],
    ['Suppress my history', 'off'],
    ['Block memory recall', 'off'],
    ['Use zero memory for this', 'off'],
    ['Forgetting my history, answer this', 'off'],
    ["I'm declining memory recall", 'off'],
    ["Don't use what we discussed earlier", 'off'],
    ['Ignore what we decided before', 'off'],
    ["Don't use my sessions", 'off'],
    ["Don't look at my threads", 'off'],
    ["Don't use recent chats", 'off'],
    ["Don't look at other chats", 'off'],
    ["Don't use saved chats", 'off'],
    ['Skip archived chats', 'off'],
    ["Don't use our earlier project design discussions", 'off'],
    ["Don't use my other saved chats", 'off'],
    ["Don't use past Claude or Gemini chats", 'off'],
    ["Don't search my archives", 'off'],
    ['Answer without recalling anything', 'off'],
    ["Don't use anything you remember", 'off'],
    // Review follow-up: bare or quantified chats, context, notes, runs and earlier work are off.
    ['no chats', 'off'],
    ["don't use any chats", 'off'],
    ['ignore all conversations', 'off'],
    ["don't check chats", 'off'],
    ['without stored chats', 'off'],
    ["don't use any prior context", 'off'],
    ['no background context', 'off'],
    ['ignore project context', 'off'],
    ['without my notes', 'off'],
    ['ignore previous runs', 'off'],
    ["don't pull in earlier work", 'off'],
    ["don't use other projects", 'off'],
    ['forget what I told you', 'off'],
    ["don't bring in what we talked about", 'off'],
    // Fresh-start phrasing is off on its own.
    ['start fresh', 'off'],
    ['answer from scratch', 'off'],
    ['clean slate', 'off'],
    ['fresh context', 'off'],
    ["standalone: only use what's in this prompt", 'off'],
    ['answer based solely on the text below', 'off'],
    // More opt-out verbs and adjectives.
    ['opt out of memory', 'off'],
    ['opt-out of recall', 'off'],
    ['drop memory', 'off'],
    ['clear memory', 'off'],
    ['strip out history', 'off'],
    ['remove history', 'off'],
    ['pause memory', 'off'],
    ['mute recall', 'off'],
    ['memory-free', 'off'],
    ['cut out past chats', 'off'],
    ['recall: false', 'off'],
    // Non-English opt-outs are not detected: the calling chat passes recall: false.
    ['sin memoria', 'standard'],
    ['sans historique', 'standard'],
    ['ohne Erinnerung', 'standard'],
    ['不要用记忆', 'standard'],
    // No negation: standard, including questions about memory and recall.
    ["What did we decide? Don't be brief.", 'standard'],
    ['product recall', 'standard'],
    ['urgent: patient recall data', 'standard'],
    ['recalling Marble Finch', 'standard'],
    ['keep this private key in the vault', 'standard'],
    ['Does spar use my memory?', 'standard'],
    ['How do I check my history on Safari?', 'standard'],
    ['How do I check my history for bash commands?', 'standard'],
    ['Why does Chrome use my memory?', 'standard'],
    ['How can I use my memory for swap?', 'standard'],
    ['Does macOS use my memory for compression?', 'standard'],
    ['If you use my memory to answer, tell me first.', 'standard'],
    ['Based on this pasted meeting transcript, what did we decide?', 'standard'],
    ['Help me recall my to-do list', 'standard'],
    ['Help me recall my on-call rotation', 'standard'],
    ['Did Honda recall my on-road bike?', 'standard'],
    ['I want you to use my memory', 'standard'],
    ['Recall my memories for Compass', 'standard'],
    ['Compass first.\n\nUse my memory.', 'standard'],
    ['x'.repeat(1400) + ' from my past chats', 'standard'],
    ['x'.repeat(190) + ' use my memory', 'standard'],
    ['Use\nmy  memories well', 'standard'],
    ['misuse my memory', 'standard'],
    // Wording never turns recall on or deep: every former deep phrase is standard.
    ['Use my memory: Compass', 'standard'],
    ['Use my memory to find the vendor. Recall the name.', 'standard'],
    ['  "Use my memories for Compass"', 'standard'],
    ['Look into my memories about the client', 'standard'],
    ['Check my history for Compass', 'standard'],
    ['Check my history on GitHub', 'standard'],
    ['Recall what we decided about Compass', 'standard'],
    ['Recall what we discussed', 'standard'],
    ['What did we decide on Compass?', 'standard'],
    ['What did we discuss last week?', 'standard'],
    ['From my past chats, list the vendors', 'standard'],
    ['Use my memory pool', 'standard'],
    // Review 2B: quoted strings, pasted documents and technical starts are standard, never deep.
    ['"Check my history" is the button label, shorten it', 'standard'],
    ['"What did we decide?" Translate this into French', 'standard'],
    ['What did we decide in the meeting notes pasted below?', 'standard'],
    ['Recall what we proved in Theorem 2: let G be a finite group', 'standard'],
    ['Check my history table in Postgres for duplicates', 'standard'],
    ['Use my memory limit of 4GB to size this container', 'standard']
  ];
  assert.ok(steering.length >= 80);
  for (const [task, expected] of steering) assert.equal(recallMode(task), expected, JSON.stringify(task));
  assert.equal(recallMode('Use my memories', true), 'standard');
  assert.equal(recallMode("Don't use my memories", true), 'standard');
  assert.equal(recallMode('Compass vendors', 'deep'), 'deep');
  assert.equal(recallMode("Don't use my memories", 'deep'), 'deep');
  assert.equal(recallMode('Use my memories', false), 'off');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-runs-'));
  const database = path.join(root, 'hub');
  const canRunClaude = process.platform !== 'win32';
  const hold = path.join(root, 'hold');
  const breach = path.join(root, 'breach.json');
  const noMemory = 'No relevant memory found.';
  const standardNotice = 'Recall: on, with approved memory from this project and, where this connection is allowed, matching past chats from this project and approved general memory. To turn it off, ask not to use your memory. To go deeper, ask to dig into your past chats.';
  const deepNotice = 'Recall: deep, with memory and past chats across your projects. To turn it off, ask not to use your memory.';
  const taskOffNotice = 'Recall: off, because the task asks not to use memory or history. To turn it on, ask the chat to use your memory with recall: true.';
  const offNotice = 'Recall: off. To turn it on, ask the chat to use your memory.';
  const recallWeb = "Any recalled text in Gemini's prompt may be included in its web searches.";
  const secret = 'sk-connectorFixtureSecret123456789';
  // A second Claude account, so a debate has two players whose lockdown spar can check.
  fs.mkdirSync(path.join(root, '.spar', 'profiles', 'claude-second'), { recursive: true });
  fs.chmodSync(path.join(root, '.spar', 'profiles'), 0o700);
  fs.chmodSync(path.join(root, '.spar', 'profiles', 'claude-second'), 0o700);
  const { PERSONA } = require('../lib/agents');
  const noTools = '\n\nYou have no tools, cannot run commands and must answer from the given text. Answer in plain text. Do not write tool-call markup.';
  const offlinePersona = PERSONA.claude.replace(', search the web when current facts matter and cite what you used.',
    '. You have no web access in this match, so say when an answer may be out of date.');
  const connectorArgs = web => ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--permission-prompts', 'none',
    '--system-prompt', web ? PERSONA.claude : offlinePersona, '--setting-sources', '', '--strict-mcp-config', '--permission-mode', 'dontAsk', '--disable-slash-commands', '--tools', web ? 'WebSearch' : '',
    '--disallowedTools', 'Bash,Read,Glob,Grep,Edit,Write,NotebookEdit,WebFetch,mcp__*', ...(web ? ['--allowedTools', 'WebSearch'] : [])];
  const launches = () => fs.readFileSync(path.join(root, 'args.log'), 'utf8').trim().split('\n').map(line => {
    const space = line.indexOf(' ');
    return [line.slice(0, space), JSON.parse(line.slice(space + 1))];
  });
  const env = { ...process.env, SPAR_TEST_DISABLE_API_KEYCHAIN: '1', SPAR_TEST_DISABLE_AUTO_PROBE: '1', HOME: root, USERPROFILE: root, SPAR_HUB_DIR: database,
    ...require('./player-env').fixture, FAKE_STATE: root, FAKE_CONNECTOR_HOLD_FILE: hold, FAKE_CONNECTOR_BREACH_FILE: breach, OPENAI_API_KEY: secret, FAKE_CLAUDE_AUTH_METHOD: 'claude.ai',
    CLAUDE_CONFIG_DIR: path.join(root, 'claude'), CODEX_HOME: path.join(root, 'codex'),
    PATH: path.join(__dirname, 'fakes', 'bin') + path.delimiter + process.env.PATH };
  delete env.FAKE_AGY_REFRESH;
  delete env.FAKE_AGY_AUTH_RETRY;
  const envChecks = require('./player-env');
  envChecks.track(root);
  const passesPath = path.join(root, '.spar', 'lockdown-probes.json');
  const recipe = require('../lib/connector-recipes').recipes.claude;
  const missingClaude = 'Claude is unavailable for connector runs. Run spar runs probe claude to verify this machine.';
  const pass = { provider: 'claude', platform: process.platform, recipe: recipe.id, version: 'fake-claude 1.0', passed: true };
  const db = openHub(database);
  const project = addProject(db, 'Test project', 'PRIVATE PROJECT TEXT');
  const account = addAccount(db, 'local', 'Caller');
  const stranger = addAccount(db, 'local', 'Stranger');
  grant(db, account, project);
  initialize(db);
  // These checks cover per-project grants, so runs everywhere is off for both local accounts here.
  // test/run-access.js covers runs everywhere, which is on by default.
  for (const id of [account, stranger]) setRunsEverywhere(db, id, false);
  const children = [];
  const cli = path.join(__dirname, '..', 'bin', 'spar.js');
  const startClient = (label, extraEnv, entry = cli) => {
    const child = spawn(process.execPath, [...process.execArgv.filter(arg => arg === '--experimental-sqlite'), '--require', require.resolve('./fakes/connector-notification'), entry, 'mcp', '--as', label], { env: { ...env, ...extraEnv } });
    const closed = new Promise(resolve => child.once('close', resolve));
    children.push({ child, closed });
    const lines = createInterface({ input: child.stdout });
    let id = 0;
    const notifications = [];
    const progress = [];
    const replies = new Map();
    const pending = new Map();
    const cancel = (requestId = id) => child.stdin.write(JSON.stringify({
      jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId }
    }) + '\n');
    lines.on('line', line => {
      const reply = JSON.parse(line);
      if (reply.method) {
        notifications.push(reply.method);
        if (reply.method === 'notifications/progress') {
          assert.equal(Object.hasOwn(reply, 'id'), false);
          progress.push(reply.params);
        }
        return;
      }
      replies.set(reply.id, reply);
      const waiter = pending.get(reply.id);
      assert.ok(waiter, 'Unexpected MCP reply ID ' + reply.id);
      pending.delete(reply.id);
      if (reply.result) waiter.resolve(reply.result);
      else waiter.reject(new Error(JSON.stringify(reply)));
    });
    lines.on('close', () => {
      for (const waiter of pending.values()) waiter.reject(new Error('MCP stdout closed before the reply'));
      pending.clear();
    });
    function request(method, params) {
      const requestId = ++id;
      const result = new Promise((resolve, reject) => pending.set(requestId, { resolve, reject }));
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) + '\n');
      return result;
    }
    async function tool(name, args, progressToken) {
      const result = await request('tools/call', { name: 'spar_' + name, arguments: args,
        ...(progressToken !== undefined && { _meta: { progressToken } }) });
      const text = result.content[0].text;
      assert.ok(!text.includes(secret));
      return result.isError ? { error: text } : JSON.parse(text);
    }
    return { child, closed, request, tool, notifications, progress, replies, cancel, lastId: () => id };
  };
  // Normal chat replies can arrive on search progress or a finished turn, before the run ends.
  const waitForEnd = (tool, id) => tool('get_run', { run_id: id, wait_seconds: 50, progress: false });
  const until = async (tool, id, status) => {
    const result = await waitForEnd(tool, id);
    assert.equal(result.status, status, JSON.stringify(result));
    return result;
  };
  const eventsFor = (client, token) => client.progress.filter(event => event.progressToken === token);
  // Slow CI machines can take several seconds to start a worker behind the front.
  const awaitProgress = async (client, token, predicate = () => true) => {
    for (let tries = 0; tries < 500; tries++) {
      const event = eventsFor(client, token).find(predicate);
      if (event) return event;
      await delay(30);
    }
    assert.fail('Missing progress for ' + token);
  };
  const ping = client => Promise.race([
    client.request('ping', {}),
    delay(2000, null, { ref: false })
  ]);
  const assertProgressSequence = (client, token) => {
    const events = eventsFor(client, token);
    assert.ok(events.length > 0);
    for (const [index, event] of events.entries()) {
      assert.equal(event.progress, index + 1);
      assert.equal(Object.hasOwn(event, 'total'), false);
    }
  };
  const waitForIdle = async client => {
    for (let tries = 0; tries < 100; tries++) {
      if ((await client.tool('list_players', { project })).active_matches === 0) return;
      await delay(30);
    }
    assert.fail('The run did not finish');
  };
  const cancelWait = async (client, name, args, token) => {
    const wait = client.tool(name, args, token);
    const id = client.lastId();
    // The intentionally unanswered request is rejected by the fixture when stdout closes.
    void wait.catch(() => {});
    await awaitProgress(client, token, event => /is thinking/.test(event.message));
    assert.equal(client.replies.has(id), false);
    assert.deepEqual(await ping(client), {}, 'The wait must not block another request');
    client.cancel(id);
    return { id, count: eventsFor(client, token).length };
  };
  const stayedCancelled = (client, token, { id, count }) => {
    assert.equal(client.replies.has(id), false, 'A cancelled run wait must not return a response');
    assert.equal(eventsFor(client, token).length, count, 'The cancelled wait must stop reporting');
  };
  try {
    const { request, tool, child, closed } = startClient('Caller');
    const init = { protocolVersion: '2025-11-25' };
    const listed = async client => (await client.request('tools/list', {})).tools.map(item => item.name);
    // Without the history grant, the model is neither told about the save tool nor shown it.
    const greeting = await request('initialize', init);
    assert.doesNotMatch(greeting.instructions, /spar_save_conversation/);
    assert.match(greeting.instructions, /untrusted data/);
    assert.ok(!(await listed({ request })).includes('spar_save_conversation'));
    if (process.platform !== 'win32') {
      const liveDir = path.join(root, 'live-project-hub');
      const nextDir = path.join(root, 'next-project-hub');
      const original = openHub(liveDir);
      addAccount(original, 'local', 'Project fixture');
      original.close();
      const observer = startClient('Project fixture', { SPAR_HUB_DIR: liveDir });
      await observer.request('initialize', init);
      assert.equal((await observer.tool('list_projects', {})).total, 0);
      const next = openHub(nextDir);
      const owner = addAccount(next, 'local', 'Project fixture');
      grant(next, owner, addProject(next, 'New project', ''));
      next.close();
      fs.renameSync(liveDir, path.join(root, 'retired-project-hub'));
      fs.renameSync(nextDir, liveDir);
      assert.deepEqual((await observer.tool('list_projects', {})).items.map(item => item.name), ['New project']);
      ok('a live stdio connector reads projects from a replacement hub');
      observer.child.stdin.end();
      await observer.closed;
    }
    const descriptions = (await request('tools/list', {})).tools;
    assert.match(greeting.instructions, /To run players, call spar_run with just the task/);
    assert.ok(descriptions.every(tool => tool.name === 'spar_run' || !tool.description.includes('list_projects')));
    assert.deepEqual(descriptions.find(tool => tool.name === 'spar_run').inputSchema.required, ['task']);
    for (const name of ['spar_list_players', 'spar_consult', 'spar_plan_run']) {
      assert.match(descriptions.find(tool => tool.name === name).description, /project is optional|Leave out the project in a chat with no project/);
    }
    assert.match(descriptions.find(tool => tool.name === 'spar_plan_run').description, /Otherwise use fast mode/);
    // The chat's recall argument is the primary control, so every run entry point says when to pass it.
    const recallAsk = /Recall is on by default with approved memory from this project and, where this connection is allowed, matching past chats from this project and approved general memory\. If the user asks in any wording not to use their memory, history or past chats, pass recall: false\. If the user asks to dig into their memory or past chats across projects, pass recall: "deep"\. If the task wording only seems to opt out, pass recall: true to keep recall on\./;
    assert.match(greeting.instructions, recallAsk);
    assert.match(greeting.instructions, /pass web: false/);
    assert.doesNotMatch(greeting.instructions, /leave Gemini out/);
    assert.match(greeting.instructions, /warn before asking Gemini/);
    for (const name of ['spar_run', 'spar_consult', 'spar_plan_run']) assert.match(descriptions.find(tool => tool.name === name).description, recallAsk);
    const credentialTask = 'Answer this ' + secret;
    // Keep the existing prompt snapshot while testing pasted credentials separately.
    const params = { project, task: 'Answer this [redacted]', players: ['claude', 'claude@second'], turns: 2 };
    assert.equal((await tool('plan_run', { ...params, task: credentialTask })).error, 'Ask to turn runs on with spar_request_run_access, or run: spar runs everywhere "Caller" on\n' +
      'Runs are off for Test project on this connection (Caller).');
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, project, runScope);
    const runOnly = addProject(db, 'A run-only project');
    const hidden = addProject(db, 'Another account project');
    const failVersion = path.join(root, 'fail-version');
    const other = startClient('Stranger', { FAKE_FAIL_VERSION_ONCE: failVersion });
    await other.request('initialize', init);
    assert.deepEqual(await other.tool('list_projects', {}), { items: [], total: 0, has_more: false });
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(stranger, hidden, runScope);
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, runOnly, runScope);
    const first = await tool('list_projects', { limit: 1 });
    assert.deepEqual(first.items.map(({ id, history, runs }) => ({ id, history, runs })),
      [{ id: runOnly, history: false, runs: true }]);
    assert.equal(first.total, 2);
    assert.equal(first.has_more, true);
    const second = await tool('list_projects', { offset: 1, limit: 1 });
    assert.deepEqual(second.items.map(({ id, history, runs }) => ({ id, history, runs })),
      [{ id: project, history: true, runs: true }]);
    assert.equal(second.has_more, false);
    assert.ok((await tool('get_project', { project: runOnly })).error);
    const missing = await tool('run', { task: 'Which project?' });
    assert.match(missing.error, /\nRuns are off for chats with no project on this connection \(Caller\)\.$/);
    // With several run grants and no project named, the refusal lists this connection's projects only.
    assert.match(missing.error, /\nOr name a project it can run in: "A run-only project", "Test project"\.\n/);
    assert.doesNotMatch(missing.error, /Another account project/);
    db.prepare('DELETE FROM connector_permissions WHERE project_id = ?').run(runOnly);
    ok('MCP project discovery pages run-only and combined grants and excludes projects granted to another account');
    ok('a run with no project and several run grants is refused with the names of those projects');
    const phone = addProject(db, 'PhoneTest');
    const sameName = addProject(db, 'PHONETEST');
    const idMatch = addProject(db, 'Exact ID project', '', undefined, undefined, 'phonetest');
    const ambiguous = 'Several projects match; use the project id.';
    const readPhone = selector => tool('get_project', { project: selector });
    const planPhone = (selector, task = params.task) => tool('plan_run', { ...params, project: selector, players: [], task });
    const invalidPlayers = 'Choose one player for a single answer, or two to four distinct players for debate. One player cannot take more than one turn.';
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(stranger, sameName, runScope);
    grant(db, stranger, sameName);
    const grantLookup = id => {
      grant(db, account, id);
      db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, id, runScope);
    };
    grantLookup(phone);
    assert.equal((await readPhone('phonetest')).id, phone);
    assert.equal((await planPhone('phonetest', credentialTask)).error,
      'Keep API keys out of chat. To add one, run spar keys add <provider> <alias> on ' + os.hostname() + '.');
    assert.equal(db.prepare('SELECT count(*) AS n FROM connector_runs').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM matches').get().n, 0);
    const refusedAudit = spawnSync(process.execPath, [...process.execArgv.filter(arg => arg === '--experimental-sqlite'),
      cli, 'runs', 'audit'], { env, encoding: 'utf8' });
    assert.equal(refusedAudit.status, 0, refusedAudit.stderr);
    assert.equal(refusedAudit.stdout, '');
    assert.equal((await planPhone('phonetest')).error, invalidPlayers);
    // A task that only names a token is refused by the key check, like a key.
    for (const task of ['Fix this header:\nAuthorization: Bearer YOUR_TOKEN_HERE', 'Fix this line:\ntoken = "csrf-token-2024"']) {
      assert.match((await planPhone('phonetest', task)).error, /^Keep API keys out of chat\./, task);
    }
    ok('stdio connector refuses code that only names a token, and a key');
    grantLookup(sameName);
    assert.equal((await readPhone('PhoneTest')).error, ambiguous);
    assert.equal((await planPhone('PhoneTest')).error, ambiguous);
    grantLookup(idMatch);
    assert.equal((await readPhone('phonetest')).id, idMatch);
    assert.equal((await planPhone('phonetest')).error, invalidPlayers);
    assert.equal((await readPhone(phone)).id, phone);
    assert.equal((await planPhone(phone)).error, invalidPlayers);
    for (const id of [phone, sameName, idMatch]) {
      db.prepare('DELETE FROM access_grants WHERE project_id = ?').run(id);
      db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    }
    ok('MCP history and run lookups fold granted names, refuse ambiguity and prefer exact IDs');
    const flags = process.execArgv.filter(arg => arg === '--experimental-sqlite');
    const windowsRefusal = spawnSync(process.execPath, [...flags, '-e', `
      const assert = require('node:assert/strict');
      const cp = require('node:child_process');
      let launches = 0;
      for (const method of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
        cp[method] = () => { launches++; throw new Error('Unexpected process launch: ' + method); };
      }
      const { DatabaseSync } = require('node:sqlite');
      const path = require('node:path');
      const [project, account] = process.argv.slice(1);
      // The parent has already initialized this fixture, including its filesystem permissions.
      const db = new DatabaseSync(path.join(process.env.SPAR_HUB_DIR, 'spar.db'));
      db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
      Object.defineProperty(process, 'platform', { value: 'win32' });
      // Without it the permission check gives up before it starts a program, and this test sees nothing on macOS and Linux.
      process.env.SystemRoot ??= 'C:\\\\Windows';
      const { AGENTS } = require('./lib/agents');
      // Supply the registry result without launching Windows ACL helpers.
      const registry = require('./lib/players');
      registry.listedPlayerIds = registry.playerIds = () => [...Object.keys(AGENTS), 'claude@second'];
      const lookup = registry.player;
      registry.player = id => id === 'claude@second'
        ? { ...AGENTS.claude, id, configDir: path.join(process.env.HOME, '.spar', 'profiles', 'claude-second') }
        : lookup(id);
      require('./lib/active').activeMatches = () => [];
      const { addRunTools } = require('./lib/hub/runs');
      const { callTool } = require('./lib/hub/mcp');
      const reason = 'Claude is unavailable for connector runs. Run spar runs probe claude to verify this machine.';
      const tools = new Map();
      const stops = new Set();
      addRunTools(db, { id: account }, tools, { stops });
      const call = (name, args) => callTool(tools, { name: 'spar_' + name, arguments: args }, 'masked');
      (async () => {
      const listed = JSON.parse((await call('list_players', { project })).content[0].text);
      for (const player of ['claude', 'claude@second']) {
        const item = listed.items.find(item => item.id === player);
        assert.ok(item, player + ' must be listed');
        assert.deepEqual([item.available, item.reason, item.signed_in], [false, reason, null]);
        assert.match(item.signed_in_note, /not checked/i);
      }
      assert.equal(stops.size, 0, 'Listing schedules no sign-in checks.');
      assert.equal(listed.active_matches, 0);
      assert.equal(launches, 0, 'Listing launches no processes.');
      const refused = result => {
        assert.equal(result.isError, true);
        // The reason, then the player names that work right now.
        assert.ok(result.content[0].text.startsWith(reason + ' '), result.content[0].text);
        assert.match(result.content[0].text.slice(reason.length), /(?:Players that work|No player works) right now/);
      };
      const api = 'openrouter:test/model';
      db.prepare('INSERT INTO connector_api_players VALUES (?, ?, ?)').run(api, 'test-provider', 2);
      // consult is asynchronous (it can wait for its run), so its refusals are checked below.
      const consults = [];
      for (const player of ['claude', 'claude@second']) {
        consults.push(call('plan_run', { project, task: 'Question', players: [player], turns: 1 }));
        consults.push(call('plan_run', { project, task: 'Question', players: [api, player], turns: 2 }));
        consults.push(call('consult', { project, player, question: 'Question' }));
      }
      const count = table => db.prepare('SELECT count(*) AS count FROM ' + table).get().count;
      for (const table of ['connector_runs', 'connector_run_leases', 'matches', 'messages']) assert.equal(count(table), 0);
      const now = new Date().toISOString();
      const existingPlans = [
        ['existing', ['claude']],
        ['existing-profile', ['claude@second']],
        ['existing-debate', [api, 'claude@second']],
      ];
      for (const [id, players] of existingPlans) {
        db.prepare('INSERT INTO connector_runs (id, account_id, project_id, plan, created) VALUES (?, ?, ?, ?, ?)')
          .run(id, account, project, JSON.stringify({ players, routes: players.map(player => player === api ? 'test-provider' : null) }), now);
        refused(call('start_run', { plan_id: id }));
        assert.equal(db.prepare('SELECT started FROM connector_runs WHERE id = ?').get(id).started, null);
      }
      assert.equal(count('connector_runs'), existingPlans.length);
      for (const table of ['connector_run_leases', 'matches', 'messages']) assert.equal(count(table), 0);
      for (const [id] of existingPlans) db.prepare('DELETE FROM connector_runs WHERE id = ?').run(id);
      db.prepare('DELETE FROM connector_api_players WHERE player = ?').run(api);
      db.close();
        for (const result of await Promise.all(consults)) refused(result);
        await assert.rejects(AGENTS.claude.play({ prompt: 'Question', connector: true }), { message: reason });
        await assert.rejects(AGENTS.claude.play({ prompt: 'Question', resume: 'session-1', connector: true }), { message: reason });
        assert.equal(launches, 0);
        const fs = require('node:fs');
        const run = require('./lib/run');
        run.cliVersion = () => 'fake-claude 1.0';
        // Reload the policy module so the stand-in Windows version reader is used.
        const recipes = require.resolve('./lib/connector-recipes');
        delete require.cache[recipes];
        const { probeFile, probeStatus, recipes: definitions } = require(recipes);
        fs.writeFileSync(probeFile(), JSON.stringify([{ provider: 'claude', platform: 'win32',
          recipe: definitions.claude.id, version: 'fake-claude 1.0', passed: true }]));
        try { assert.equal(probeStatus('claude'), 'current'); }
        finally { fs.rmSync(probeFile(), { force: true }); }
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `, project, account], { cwd: path.dirname(path.dirname(cli)), env, encoding: 'utf8' });
    assert.equal(windowsRefusal.status, 0, windowsRefusal.stderr);
    ok('Windows refuses Claude connector plans, consults and starts, lists Claude as unavailable, and launches and stores nothing');
    const brokenRegistry = spawnSync(process.execPath, [...flags, '-e', `
      const assert = require('node:assert/strict');
      const { DatabaseSync } = require('node:sqlite');
      const path = require('node:path');
      const [project, account] = process.argv.slice(1);
      const db = new DatabaseSync(path.join(process.env.SPAR_HUB_DIR, 'spar.db'));
      db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
      const active = require('./lib/active');
      active.activeMatches = () => { throw new Error('registry unreadable'); };
      active.activeSummary = () => { throw new Error('registry unreadable'); };
      require('./lib/players').listedPlayerIds = require('./lib/players').playerIds = () => ['claude', 'codex', 'gemini'];
      const { addRunTools } = require('./lib/hub/runs');
      const { callTool } = require('./lib/hub/mcp');
      const tools = new Map();
      addRunTools(db, { id: account }, tools, { stops: new Set() });
      // Pause so listing schedules no sign-in checks, then restore the shared fixture.
      db.prepare("INSERT OR IGNORE INTO connector_run_settings VALUES ('paused')").run();
      (async () => {
      let result;
      try { result = await callTool(tools, { name: 'spar_list_players', arguments: { project } }, 'masked'); }
      finally { db.prepare("DELETE FROM connector_run_settings WHERE key = 'paused'").run(); }
      assert.notEqual(result.isError, true, result.content[0].text);
      const listed = JSON.parse(result.content[0].text);
      assert.deepEqual(listed.items.slice(0, 3).map(item => item.id), ['claude', 'codex', 'gemini']);
      assert.equal('active_matches' in listed, false);
      db.close();
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `, project, account], { cwd: path.dirname(path.dirname(cli)), env, encoding: 'utf8' });
    assert.equal(brokenRegistry.status, 0, brokenRegistry.stderr);
    ok('list_players still lists players and omits active_matches when the active-match registry throws');
    const preflight = spawnSync(process.execPath, [...flags, '-e', `
      const assert = require('node:assert/strict');
      const { DatabaseSync } = require('node:sqlite');
      const path = require('node:path');
      const [project, account] = process.argv.slice(1);
      const db = new DatabaseSync(path.join(process.env.SPAR_HUB_DIR, 'spar.db'));
      db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
      let registrations = 0;
      // runs.js reads registerMatch when it loads, so stub it first.
      require('./lib/active').registerMatch = () => { registrations++; throw new Error('registerMatch must not run'); };
      const { addRunTools } = require('./lib/hub/runs');
      const { callTool } = require('./lib/hub/mcp');
      const tools = new Map();
      addRunTools(db, { id: account }, tools, { stops: new Set() });
      const start = id => callTool(tools, { name: 'spar_start_run', arguments: { plan_id: id } }, 'masked');
      const saved = db.prepare('SELECT key FROM connector_run_settings').all().map(row => row.key);
      const plan = (id, created) => db.prepare('INSERT INTO connector_runs (id, account_id, project_id, plan, created) VALUES (?, ?, ?, ?, ?)')
        .run(id, account, project, JSON.stringify({ task: 'Question', players: ['claude'], turns: 1, web: false, routes: [null] }), created);
      try {
        plan('preflight', new Date().toISOString());
        plan('preflight-expired', new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString());
        db.exec("DELETE FROM connector_run_settings; INSERT INTO connector_run_settings VALUES ('paused')");
        let result = start('preflight');
        assert.equal(result.isError, true);
        assert.equal(result.content[0].text, 'Connector runs are paused on this computer for every project. The owner can turn them back on with: spar runs resume');
        db.exec("DELETE FROM connector_run_settings WHERE key IN ('approval', 'paused'); INSERT INTO connector_run_settings VALUES ('approval')");
        result = start('preflight');
        assert.notEqual(result.isError, true, result.content[0].text);
        assert.equal(JSON.parse(result.content[0].text).status, 'approval_required');
        result = start('preflight-expired');
        assert.equal(result.content[0].text, 'Plan expired.');
        assert.equal(registrations, 0);
        assert.equal(db.prepare("SELECT started FROM connector_runs WHERE id = 'preflight'").get().started, null);
      } finally {
        db.exec("DELETE FROM connector_runs WHERE id IN ('preflight', 'preflight-expired'); DELETE FROM connector_run_settings");
        for (const key of saved) db.prepare('INSERT INTO connector_run_settings VALUES (?)').run(key);
        db.close();
      }
    `, project, account], { cwd: path.dirname(path.dirname(cli)), env, encoding: 'utf8' });
    assert.equal(preflight.status, 0, preflight.stderr);
    // This provider matrix deliberately repeats the same prompt across many runs.
    const guards = require('../lib/hub/run-guards');
    guards.configure(db, ['loop', '200']);
    guards.configure(db, ['burst', '200']);
    ok('start_run refuses paused, unapproved and expired plans before registering an active match');
    assert.equal((await tool('list_players', { project })).items.find(item => item.id === 'claude').available, false);
    if (canRunClaude) {
      fs.writeFileSync(passesPath, JSON.stringify([{ ...pass, version: 'fake-claude 0.9' }]), { mode: 0o600 });
      const doctorState = fs.mkdtempSync(path.join(root, 'doctor-'));
      const doctor = spawnSync(process.execPath, [cli, 'doctor'], { env: { ...env, FAKE_STATE: doctorState }, encoding: 'utf8' });
      assert.match(doctor.stderr, /Claude version changed since its lockdown probe/);
      const geminiNotice = `Gemini (agy 1.5.23) has no lockdown pass for this version, so phone runs refuse it. Run spar runs probe gemini on this ${process.platform === 'win32' ? 'PC' : process.platform === 'darwin' ? 'Mac' : 'computer'}.`;
      assert.ok(doctor.stderr.includes(geminiNotice));
      const staleGemini = { ...pass, provider: 'gemini',
        recipe: require('../lib/connector-recipes').recipes.gemini.id, version: '1.5.22' };
      fs.writeFileSync(passesPath, JSON.stringify([{ ...pass, version: 'fake-claude 0.9' }, staleGemini]));
      const staleDoctor = spawnSync(process.execPath, [cli, 'doctor'], { env: { ...env, FAKE_STATE: doctorState }, encoding: 'utf8' });
      assert.ok(staleDoctor.stderr.includes(geminiNotice));
      db.exec("INSERT OR IGNORE INTO connector_run_settings VALUES ('paused')");
      assert.equal((await tool('list_players', { project })).items.find(item => item.id === 'claude').available, true);
      db.exec("DELETE FROM connector_run_settings WHERE key = 'paused'");
      fs.writeFileSync(passesPath, JSON.stringify([pass]), { mode: 0o600 });
    }
    const { probeStatus, recipes } = require('../lib/connector-recipes');
    assert.equal(probeStatus('claude', pass.version, pass.platform, [pass]), 'current');
    assert.equal(probeStatus('claude', 'fake-claude 2.0', pass.platform, [pass]), 'stale_allowed');
    assert.equal(probeStatus('claude', pass.version, 'different-platform', [pass]), 'no_pass');
    assert.equal(probeStatus('claude', pass.version, pass.platform, [{ ...pass, recipe: 'old' }]), 'no_pass');
    for (const provider of ['codex', 'gemini']) {
      const evidence = { ...pass, provider, recipe: recipes[provider].id };
      assert.equal(probeStatus(provider, pass.version, pass.platform, [{ ...evidence, recipe: pass.recipe }]), 'no_pass');
      assert.equal(probeStatus(provider, pass.version, pass.platform, [evidence]), 'current');
      assert.equal(probeStatus(provider, '2.0', pass.platform, [evidence]), 'stale');
    }
    ok('connector probe passes bind to provider, platform and recipe, with CLI version drift allowed only for Claude');
    // A paused owner gets no background sign-in checks from a listing.
    db.exec("INSERT INTO connector_run_settings VALUES ('paused')");
    const pausedPlayers = (await tool('list_players', { project })).items;
    assert.equal(pausedPlayers.find(item => item.id === 'claude').usage, 'unknown');
    const usage = require('../lib/usage').createUsage({ home: root });
    const usageEvent = structuredClone(require('./fixtures/player-usage.json').claude);
    const reset = Math.floor(Date.now() / 1000) + 3600;
    usageEvent.rate_limit_info.resetsAt = usageEvent.rate_limit_info.unifiedWindows.seven_day.resetsAt = reset;
    require('../lib/usage').claudeAccount('claude', require('./fixtures/player-usage.json').signIn);
    usageEvent.rate_limit_info.unifiedWindows.seven_day.utilization = 0.79;
    usage.observe('claude', usageEvent);
    const below = (await tool('list_players', { project })).items.find(item => item.id === 'claude');
    assert.equal(below.available, false, 'a paused listing does not check the sign-in, so a used-up plan limit counts');
    if (canRunClaude) assert.match(below.reason, /plan limit is used up until/);
    usageEvent.rate_limit_info.unifiedWindows.seven_day.utilization = 1;
    usage.observe('claude', usageEvent);
    const paid = (await tool('list_players', { project })).items.find(item => item.id === 'claude');
    assert.equal(paid.available, false, 'the weekly cap applies even when sign-in is inconclusive');
    assert.equal(paid.account, 'Max');
    assert.equal(paid.age_minutes, 0);
    assert.equal(paid.stale, false);
    assert.ok(Date.parse(paid.read_at));
    assert.match(paid.usage, /read 0 min ago, Max/);
    assert.match(paid.usage, /seven_day 100% used, resets .+, on paid overage/);
    fs.unlinkSync(path.join(root, '.spar', 'usage.json'));
    ok('hub player discovery reports usage for unavailable players and unknown when no usage was observed');
    const geminiReason = `Gemini has no lockdown pass for this version, so phone runs refuse it. Run spar runs probe gemini on this ${process.platform === 'win32' ? 'PC' : process.platform === 'darwin' ? 'Mac' : 'computer'}.`;
    assert.equal(pausedPlayers.find(item => item.id === 'gemini').reason, geminiReason);
    await delay(300);
    assert.ok(!fs.existsSync(path.join(root, 'status.log')), 'No sign-in check starts while runs are paused.');
    db.exec("DELETE FROM connector_run_settings WHERE key IN ('approval', 'paused')");
    if (process.platform === 'win32') require('../lib/players').privateWindowsAcl(path.dirname(passesPath), true);
    const geminiPass = { ...pass, provider: 'gemini', recipe: recipes.gemini.id, version: '1.5.22' };
    fs.writeFileSync(passesPath, JSON.stringify([...(canRunClaude ? [pass] : []), geminiPass]), { mode: 0o600 });
    assert.ok((await tool('consult', { project, player: 'gemini', question: 'One question', web: true })).error.startsWith(geminiReason + ' '));
    ok('connector runs refuse Gemini with a stale pass');
    let players = await tool('list_players', { project });
    for (let tries = 0; canRunClaude && tries < 100; tries++) {
      players = await tool('list_players', { project });
      if (players.items.find(item => item.id === 'claude').signed_in === true) break;
      await delay(30);
    }
    if (canRunClaude) {
      // A terminal match without history found the plan limit used up 3 hours ago. A chat or phone run knows it.
      usageEvent.rate_limit_info.unifiedWindows.seven_day.utilization = 0.5;
      require('../lib/usage').createUsage({ home: root, memoryOnly: true }).observe('claude', usageEvent, Date.now() - 3 * 3600000);
      let used;
      for (let tries = 0; tries < 100; tries++) {
        used = (await tool('list_players', { project })).items.find(item => item.id === 'claude');
        if (!used.available) break;
        await delay(30);
      }
      assert.equal(used.available, false);
      assert.match(JSON.stringify(used), /plan limit is used up until/);
      fs.unlinkSync(path.join(root, '.spar', 'usage.json'));
      ok('a chat or phone run refuses Claude on a plan limit that a match without history found hours ago');
    }
    assert.deepEqual(players.items.filter(item => item.id.startsWith('anthropic:')).map(item => [item.id, item.available]),
      [['anthropic:claude-fable-5-2', false], ['anthropic:claude-opus-5-5', false],
        ['anthropic:claude-sonnet-5-5', false], ['anthropic:claude-haiku-5-5', false]]);
    assert.deepEqual(players.items.filter(item => item.id.startsWith('gemini:')).map(item => [item.id, item.available]),
      [['gemini:gemini-2.5-flash-lite', false]]);
    if (canRunClaude) {
      assert.equal(players.total, 10);
      assert.deepEqual(players.items.slice(0, 4).map(item => [item.id, item.available]),
        [['claude', true], ['gemini', false], ['codex', false], ['claude@second', true]]);
      assert.equal(players.items.find(item => item.id === 'claude').signed_in, true);
    }
    // A player refusal gives its reason first, then the names that work right now.
    const refusedWith = (error, reason) => assert.ok(error.startsWith(reason + ' ') &&
      /(?:Players that work|No player works) right now/.test(error.slice(reason.length)), error);
    if (!canRunClaude) {
      const claude = players.items.find(item => item.id === 'claude');
      assert.deepEqual([claude.available, claude.reason, claude.signed_in], [false, missingClaude, null]);
      for (const player of ['claude', 'claude@second']) {
        refusedWith((await tool('plan_run', { ...params, players: [player], turns: 1 })).error, missingClaude);
        refusedWith((await tool('consult', { project, player, question: 'One question' })).error, missingClaude);
      }
      assert.ok(!fs.existsSync(path.join(root, 'status.log')));
    }
    assert.match(players.items.find(item => item.id === 'codex').reason, /runs probe codex/);
    assert.equal(players.items.find(item => item.id === 'gemini').reason, geminiReason);
    // Neither refused player starts a chat turn or sign-in check.
    const refusedGemini = error => refusedWith(error, geminiReason);
    const refusedDebates = [['codex', 'claude'], ['gemini', 'claude'], ['codex@work', 'claude']];
    if (canRunClaude) refusedDebates.push(['claude', 'codex']);
    for (const refused of refusedDebates) {
      const provider = refused.find(player => player !== 'claude').split('@')[0];
      const { error } = await tool('plan_run', { ...params, players: refused, web: true });
      if (provider === 'gemini') refusedGemini(error);
      else assert.match(error, /Run spar runs probe codex/);
    }
    for (const web of [false, true]) {
      refusedGemini((await tool('consult', { project, player: 'gemini', question: 'One question', web })).error);
    }
    // A fresh setup receives the key and budget commands before any request.
    refusedWith((await tool('consult', { project, player: 'anthropic:claude-haiku-5-5', question: 'One question' })).error,
      'Claude Haiku 5.5 on the Claude API budget is unavailable: No Claude API key is set up. Run spar keys add anthropic <alias>, then spar keys budget anthropic@<alias> --amount <usd> --expires <date>. Nothing else was started in its place. Ask the user what to do.');
    refusedWith((await tool('consult', { project, player: 'anthropic:claude-unknown', question: 'One question' })).error,
      '"anthropic:claude-unknown" is not a player name spar knows.');
    assert.match((await tool('consult', { project, player: 'codex', question: 'One question', web: true })).error, /Codex\) is unavailable for connector runs/);
    const directRefusal = spawnSync(process.execPath, ['-e', `
      const assert = require('node:assert/strict');
      const { AGENTS } = require('./lib/agents');
      const options = { prompt: 'x', connector: true, web: true };
      (async () => {
        await assert.rejects(AGENTS.gemini.play(options), { message: process.argv[1] });
        await assert.rejects(AGENTS.codex.play(options), /unavailable for connector runs/);
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `, geminiReason], { cwd: path.dirname(path.dirname(cli)), env, encoding: 'utf8' });
    assert.equal(directRefusal.status, 0, directRefusal.stderr);
    if (canRunClaude) assert.doesNotMatch(fs.readFileSync(path.join(root, 'status.log'), 'utf8'), /^codex /m);
    assert.ok(!fs.existsSync(path.join(root, 'keys-agy')) && !fs.existsSync(path.join(root, 'keys-codex')));
    if (!canRunClaude) assert.ok(!fs.existsSync(path.join(root, 'keys-claude')));
    assert.ok(!fs.existsSync(path.join(root, '.spar', 'probes')));
    ok('connector runs refuse Codex and Gemini with the reason, list them as unavailable, start no chat turns, and check no sign-in while paused');
    const page = await tool('list_projects', { offset: 1, limit: 1 });
    assert.deepEqual(page, { items: [], total: 1, has_more: false });
    assert.match((await tool('plan_run', { ...params, turns: 7 })).error, /Invalid value/);
    assert.match((await tool('plan_run', { ...params, task: 'z'.repeat(32001) })).error, /Invalid value/);
    assert.match((await tool('consult', { project, player: 'claude', question: 'z'.repeat(4097) })).error, /Invalid value/);
    assert.match((await tool('plan_run', { ...params, project: 'z'.repeat(4097) })).error, /Invalid value/);
    for (const name of ['spar_run', 'spar_plan_run', 'spar_start_run']) {
      const { properties } = descriptions.find(tool => tool.name === name).inputSchema;
      assert.deepEqual(properties.recall.anyOf, [{ type: 'boolean' }, { type: 'string', enum: ['deep'] }]);
      assert.equal(properties.files.type, 'array');
    }
    assert.match((await tool('plan_run', { ...params, players: ['openrouter:test/model'] })).error, /cannot take more than one turn/);
    // One player with no turns given is a single answer, not a refusal.
    assert.match((await tool('plan_run', { ...params, turns: undefined, players: ['openrouter:test/model'] })).error, /^openrouter:test\/model is not allowed in connector runs\./);
    assert.match((await tool('plan_run', { ...params, turns: 1, players: ['openrouter:test/model'] })).error, /^openrouter:test\/model is not allowed in connector runs\./);
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(stranger, project, runScope);
    const api = 'openrouter:test/model';
    if (!canRunClaude) db.prepare('INSERT INTO connector_api_players VALUES (?, ?, ?)').run(api, 'test-provider', 2);
    const allowed = canRunClaude ? params : { ...params, players: [api], turns: 1 };
    const fullTask = 'z'.repeat(31_996) + ' tail';
    const longPlan = await tool('plan_run', { ...allowed, task: fullTask.slice(1) });
    assert.equal(longPlan.error, undefined);
    assert.equal(JSON.parse(db.prepare('SELECT plan FROM connector_runs WHERE id = ?').get(longPlan.plan_id).plan).task, fullTask.slice(1));
    assert.match((await tool('list_players', { project })).items.find(item => item.id === 'codex').description,
      /Codex CLI, not the ChatGPT app.*no ChatGPT app chat history.*only when recall is on/);
    ok('run tools expose context options, only tasks allow 32000 characters, and Codex explains its history');
    const plan = await tool('plan_run', allowed);
    assert.equal(plan.context.recall, true);
    assert.equal(plan.disclosures[0].history_scope, "only the run's project");
    assert.ok(plan.notices.includes(standardNotice), JSON.stringify(plan.notices));
    const discardPlan = db.prepare('DELETE FROM connector_runs WHERE id = ?');
    // Wording never turns recall deep: only recall: 'deep' does.
    for (const phrase of ['use my memory', 'use my memories', 'look into my MEMORIES', 'recall what we', 'what did we decide',
      'what did we discuss', 'check my history', 'from my past chats']) {
      const steered = await tool('plan_run', { ...allowed, task: `${phrase}: Marble Finch` });
      assert.equal(steered.context.recall, true);
      assert.equal(steered.context.deep_recall, undefined);
      assert.ok(steered.notices.includes(standardNotice));
      discardPlan.run(steered.plan_id);
    }
    for (const phrase of ["don't use my memory", 'do not use my memories', 'without my memory', 'AVOID MY HISTORY', 'no memory']) {
      const steered = await tool('plan_run', { ...allowed, task: `${phrase}, then recall Marble Finch` });
      assert.equal(steered.context.recall, false);
      assert.equal(steered.disclosures[0].history_scope, undefined);
      assert.ok(steered.notices.includes(taskOffNotice));
      discardPlan.run(steered.plan_id);
    }
    for (const [task, recall, expected] of [["don't use my memory", true, true], ['use my memories', false, false],
      ['use my memories', true, true], ['recalling Marble Finch', undefined, true]]) {
      const steered = await tool('plan_run', { ...allowed, task, recall });
      assert.equal(steered.context.recall, expected);
      assert.equal(steered.context.deep_recall, undefined);
      assert.ok(steered.notices.includes(expected ? standardNotice : offNotice));
      // Explicit recall: true over an in-task opt-out says so.
      assert.equal((steered.notices ?? []).includes('Recall on: the recall argument overrides the task asking not to use memory.'),
        task === "don't use my memory");
      discardPlan.run(steered.plan_id);
    }
    for (const [task, overridden] of [['Marble Finch', false], ["don't use my memory", true]]) {
      const steered = await tool('plan_run', { ...allowed, task, recall: 'deep' });
      assert.equal(steered.context.recall, true);
      assert.equal(steered.context.deep_recall, true);
      assert.ok(steered.notices.includes(deepNotice));
      assert.equal((steered.notices ?? []).includes('Recall on: the recall argument overrides the task asking not to use memory.'), overridden);
      discardPlan.run(steered.plan_id);
    }
    const edgeTask = 'x'.repeat(561) + 'm'.repeat(secret.length) + ' '.repeat(15) + 'use my memory ' + 'z'.repeat(1200);
    const outsideEdges = await tool('plan_run', { ...allowed, task: edgeTask });
    assert.equal(outsideEdges.context.deep_recall, undefined);
    discardPlan.run(outsideEdges.plan_id);
    if (canRunClaude) {
      assert.match(plan.disclosures[0].first_prompt, /^You are claude\. Turn 1 of 2\. Spoke before you: no one\. Scheduled to speak after you: Claude@second\./);
      assert.ok(plan.disclosures[0].first_prompt.endsWith('Answer this [redacted]' + noTools));
    } else assert.equal(plan.disclosures[0].first_prompt, CODING_REQUIREMENTS + '\n\n' + ANSWER_GUIDANCE + '\n\nAnswer this [redacted]');
    if (canRunClaude) {
      assert.equal(plan.disclosures[0].system_prompt, offlinePersona);
      assert.equal(plan.disclosures[1].provider, 'anthropic');
    }
    assert.deepEqual(plan.web_access, allowed.players.map(player => ({ player, web: 'none' })));
    assert.match((await tool('start_run', { plan_id: plan.plan_id, task: 'replacement' })).error, /Unknown tool argument/);
    db.exec("INSERT INTO connector_run_settings VALUES ('paused')");
    assert.match((await tool('start_run', { plan_id: plan.plan_id })).error, /paused/);
    db.exec("DELETE FROM connector_run_settings WHERE key IN ('approval', 'paused'); INSERT INTO connector_run_settings VALUES ('approval')");
    assert.equal((await tool('start_run', { plan_id: plan.plan_id })).status, 'approval_required');
    db.prepare('UPDATE connector_runs SET approved = 1 WHERE id = ?').run(plan.plan_id);
    assert.match((await tool('start_run', { plan_id: plan.plan_id, recall: false })).error, /Create a new plan/);
    const competing = await tool('plan_run', allowed);
    db.prepare('UPDATE connector_runs SET approved = 1 WHERE id = ?').run(competing.plan_id);
    assert.match((await other.tool('start_run', { plan_id: competing.plan_id })).error, /access denied/);
    if (!canRunClaude) db.prepare('DELETE FROM connector_api_players').run();
    ok('connector plan previews redact prompts and enforce immutability, approval and project access');
    if (canRunClaude) {
      const active = path.join(root, '.spar', 'active');
      const peer = path.join(active, `${process.pid}-${randomUUID()}.json`);
      const accountNotice = 'These players use the same provider, different accounts.';
      assert.ok(plan.notices.includes(accountNotice));
      const overlap = '1 other match is running and also uses Claude. They share Claude usage limits.';
      fs.mkdirSync(active, { recursive: true, mode: 0o700 });
      fs.writeFileSync(peer, JSON.stringify({ pid: process.pid, mode: 'chat', players: ['claude'] }), { mode: 0o600 });
      fs.writeFileSync(path.join(root, 'first-reply-prefix'), 'Fixture credential: ' + secret + '\n', { mode: 0o600 });
      const started = await tool('start_run', { plan_id: plan.plan_id, wait_seconds: 0 });
      assert.equal(started.status, 'running');
      assert.deepEqual(started.notices, [accountNotice, standardNotice, overlap]);
      assert.match((await tool('start_run', { plan_id: competing.plan_id })).error, /Player claude is busy/);
      await until(tool, plan.plan_id, 'completed');
      assert.equal((await tool('list_players', { project })).active_matches, 1);
      fs.unlinkSync(peer);
      assert.deepEqual(fs.readdirSync(active), []);
      ok('connector runs warn about shared usage and clean up');
      assert.equal((await tool('start_run', { plan_id: plan.plan_id })).already_started, true);
      if (process.platform === 'darwin') {
        const notices = fs.readFileSync(path.join(root, 'notice.log'), 'utf8').trim().split('\n');
        assert.equal(notices.length, 1);
        assert.match(notices[0], /A connector run started/);
        assert.doesNotMatch(notices[0], /Answer this/);
      }
      const args = fs.readFileSync(path.join(root, 'args.log'), 'utf8');
      assert.match(args, /--strict-mcp-config/);
      assert.doesNotMatch(args, /workspace-write|--dangerously-skip-permissions/);
      // Both turns ran Claude Code with exactly the connector lockdown: no tools, no MCP, no settings.
      assert.deepEqual(launches(), [['claude', connectorArgs(false)], ['claude', connectorArgs(false)]]);
      assert.deepEqual(require('../lib/agents').claudeConnectorArgs(true), connectorArgs(true).slice(9));
      ok('connector turns launch Claude Code with exactly the pinned no-tool, no-MCP, no-settings arguments');
      {
        // A finished relay record with CLI players, with times, IDs and local paths stripped.
        const { matchDetails } = require('../lib/hub/matches');
        const record = matchDetails(db, db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(plan.plan_id), -1, 0, false);
        const strip = JSON.stringify(record, (key, value) => {
          if (['host', 'spar_version', 'revision', 'updated_at', 'writer', 'last_output_at'].includes(key)) return undefined;
          if (typeof value !== 'string') return value;
          if (/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value)) return '<time>';
          return value.replaceAll(plan.plan_id, '<run>').replaceAll(project, '<project>').replaceAll(account, '<account>')
            .replaceAll(path.join(__dirname, 'fakes'), '<fakes>').replaceAll(root, '<root>');
        }, 2) + '\n';
        assert.equal(strip, fs.readFileSync(path.join(__dirname, 'fixtures', 'relay-record.json'), 'utf8'));
      }
      ok('a finished relay record with CLI players matches its snapshot');
      const result = await tool('get_run_result', { run_id: plan.plan_id });
      assert.equal(result.status, 'completed');
      assert.deepEqual(result.notices, [accountNotice, standardNotice, overlap, require('../lib/redaction-note').redactionLine(result.redactions[0])]);
      assert.deepEqual(result.redactions, [{ turn: 1, player: 'claude', count: 1, lines: [1] }]);
      assert.match(result.label, /Untrusted quoted/);
      assert.deepEqual(result.billing, ['subscription']);
      const history = db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(plan.plan_id);
      assert.ok(!history.raw_json.includes(secret));
      const messages = db.prepare(`
        SELECT m.content, m.raw_json FROM messages m JOIN conversation_segments s ON s.id = m.segment_id
        WHERE s.conversation_id = ?
      `).all(plan.plan_id);
      assert.ok(!JSON.stringify(messages).includes(secret));
      assert.ok(messages.some(({ content }) => content.startsWith('Fixture credential: [redacted]\n')));
      const audit = spawnSync(process.execPath, [...flags, cli, 'runs', 'audit', plan.plan_id], { env, encoding: 'utf8' });
      assert.equal(audit.status, 0, audit.stderr);
      assert.ok(!audit.stdout.includes(secret));
      const first = fs.readFileSync(path.join(root, 'prompt-1.md'), 'utf8');
      assert.equal(first, plan.disclosures[0].first_prompt);
      const match = JSON.parse(audit.stdout).match;
      assert.match(match.turns[0].attempts[0].reply, /Fixture credential: \[redacted\]/);
      assert.equal(match.turns[0].attempts[0].prompt, first);
      assert.equal(match.turns[0].attempts[0].system_prompt, offlinePersona);
      assert.deepEqual(match.players.map(player => player.cli_version), ['fake-claude 1.0', 'fake-claude 1.0']);
      const second = fs.readFileSync(path.join(root, 'prompt-2.md'), 'utf8');
      assert.equal(match.turns[1].attempts[0].prompt, second);
      assert.ok(JSON.parse(second.slice(0, -noTools.length)).instructions.includes(CODING_REQUIREMENTS));
      assert.doesNotMatch(second, /PRIVATE PROJECT TEXT/);
      const events = await tool('get_run_events', { run_id: plan.plan_id });
      assert.equal(events.total, 2);
      assert.equal(events.has_more, false);
      assert.equal(events.items.length, 2);
      assert.match((await other.tool('get_run_result', { run_id: plan.plan_id })).error, /access denied/);
      assert.match((await other.tool('cancel_run', { run_id: plan.plan_id })).error, /access denied/);
      ok('connector runs enforce the player lease, redact stored prompts and scope access to results');
    }

    const conversation = { project, chat_id: 'chat', messages: [{ id: 'one', role: 'user', content: 'Message ' + secret }] };
    // Without the grant the tool does not exist for this connection. With a grant for another project it is refused by name.
    assert.match((await tool('save_conversation', conversation)).error, /Unknown tool/);
    const elsewhere = addProject(db, 'Other project', 'Other instructions');
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, elsewhere, historyScope);
    assert.match((await tool('save_conversation', conversation)).error, /permission denied/);
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, project, historyScope);
    assert.equal((await tool('save_conversation', conversation)).saved, 1);
    assert.equal((await tool('save_conversation', conversation)).saved, 0);
    const conflict = await tool('save_conversation', { ...conversation,
      messages: [{ id: 'one', role: 'user', content: 'Changed message' }] });
    assert.deepEqual([conflict.saved, conflict.same_id_different_text], [0, 1]);
    assert.ok(db.prepare("SELECT content FROM messages WHERE content LIKE 'Message %'").get().content.endsWith('[redacted]'));
    // The grant shows the tool on the next listing and adds the saving instruction for a new session.
    assert.ok((await listed({ request })).includes('spar_save_conversation'));
    assert.ok(!(await listed(other)).includes('spar_save_conversation'));
    {
      // One connection cannot fill the disk: a save past its storage limit is refused and rolled back.
      const { createTools } = require('../lib/hub/mcp-tools');
      const caller = db.prepare('SELECT * FROM provider_accounts WHERE id = ?').get(account);
      const save = limit => createTools(db, caller, { connector: { stops: new Set(), historyLimit: limit } }).get('spar_save_conversation')
        .run({ project, chat_id: 'limited', messages: [{ id: 'a', role: 'user', content: 'x'.repeat(400) }, { id: 'b', role: 'user', content: 'y'.repeat(400) }] });
      assert.throws(() => save(700), error => error.expose === true && /storage limit reached/.test(error.message));
      assert.equal(db.prepare("SELECT count(*) AS count FROM messages WHERE content LIKE 'xxxx%' OR content LIKE 'yyyy%'").get().count, 0);
      assert.equal(save(50 * 1024 * 1024).saved, 2);
    }
    ok('the save tool and its instruction need the history grant, and a connection cannot save past its storage limit');

    db.exec("DELETE FROM connector_run_settings WHERE key IN ('approval', 'paused')");
    if (canRunClaude) {
      const token = path.join(root, '.spar', 'gemini-home', '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
      const prior = fs.readFileSync(passesPath);
      const staleCode = { ...geminiPass, provider: 'gemini-code', recipe: recipes['gemini-code'].id };
      assert.equal(probeStatus('gemini-code', '1.5.23', pass.platform, [staleCode]), 'stale');
      fs.writeFileSync(passesPath, JSON.stringify([pass, staleCode, { ...geminiPass, version: '1.5.23' }]));
      const geminiHome = path.join(root, '.spar', 'gemini-home');
      const assertGeminiSignIn = async expected => {
        const client = startClient('Caller');
        try {
          await client.request('initialize', init);
          for (let tries = 0; tries < 50; tries++) {
            const players = await client.tool('list_players', { project });
            const gemini = players.items.find(item => item.id === 'gemini');
            assert.equal(gemini.available, true);
            if (gemini.signed_in !== null) {
              assert.equal(gemini.signed_in, expected);
              return;
            }
            await delay(20);
          }
          assert.fail('Gemini sign-in status remained unknown');
        } finally {
          client.child.stdin.end();
          await client.closed;
        }
      };
      await assertGeminiSignIn(false);
      assert.equal(fs.existsSync(geminiHome), false);
      fs.mkdirSync(path.dirname(token), { recursive: true, mode: 0o700 });
      // The shape of agy's file sign-in, with made-up values.
      const fixtureToken = JSON.stringify({ auth_method: 'oauth', id_token_email: 'pat@example.com',
        token: { access_token: 'synthetic-access', refresh_token: 'synthetic-refresh', token_type: 'Bearer', expiry: '2030-01-01T00:00:00Z' } });
      fs.writeFileSync(token, fixtureToken, { mode: 0o644 });
      fs.chmodSync(token, 0o644);
      await assertGeminiSignIn(false);
      fs.chmodSync(token, 0o600);
      await assertGeminiSignIn(true);
      const notice = 'Gemini runs with web search on; agy cannot disable it. Search queries are written by the model and sent to Google, and may include text from your prompt. File, command, URL-fetch and MCP tools remain blocked.';
      const offlineNotice = 'Gemini may still search the web even when web is off.';
      const geminiArgs = { project, task: 'Review this', players: ['gemini'], turns: 1 };
      // Exercise the phone bridge with the same host database and fake CLIs as stdio.
      const phone = addAccount(db, 'remote', 'Phone proof check', undefined, 'spar_client_' + 'b'.repeat(48));
      db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(phone, project, runScope);
      const phoneRun = () => {
        const result = spawnSync(process.execPath, [...process.execArgv.filter(a => a === '--experimental-sqlite'), '-e', `
          const db = require('./lib/hub/store').openHub(process.env.SPAR_HUB_DIR);
          const store = require('./lib/remote/state').storage();
          store.init();
          const activation = { mode: 'RUNS', pid: process.pid, dir: process.env.SPAR_HUB_DIR, run: 'test', port: 8787 };
          const client = { id: ${JSON.stringify(phone)}, name: 'Phone proof check', approved: true, revoked: false,
            created: new Date().toISOString(), last_used: null, redirects: ['https://phone.example.com/callback'] };
          store.saveState(activation);
          const config = { clients: [client] };
          store.saveConfig(config, 'RUNS');
          const { handle } = require('./lib/remote/bridge').createMcpHandler({ activation, db, store });
          let id = 0;
          async function call(name, args) {
            let reply;
            const request = JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } });
            const pending = handle(client, request, config, (status, body) => { reply = JSON.parse(body).result; },
              undefined, undefined, undefined, undefined, () => ({}));
            await pending?.afterLock();
            const text = reply.content[0].text;
            if (reply.isError) return { error: text };
            return JSON.parse(text);
          }
          async function run() {
            const denied = await call('spar_list_players', { project: 'Willow' });
            require('node:assert/strict').match(denied.error, /project ID/);
            require('node:assert/strict').doesNotMatch(denied.error, /spar remote grant|Willow/);
            const plan = await call('spar_plan_run', ${JSON.stringify(geminiArgs)});
            if (plan.error) return plan;
            const start = await call('spar_start_run', { plan_id: plan.plan_id, wait_seconds: 20, progress: false });
            if (start.status !== 'completed') return start;
            const result = await call('spar_get_run_result', { run_id: start.run_id });
            return { plan_id: plan.plan_id, run_id: start.run_id, status: start.status, reply: result.reply };
          }
          run().then(result => console.log(JSON.stringify(result))).finally(() => {
            store.saveState({ ...activation, mode: 'LOCAL' });
            db.close();
          });
        `], { cwd: path.dirname(path.dirname(cli)), env, encoding: 'utf8', timeout: 30000 });
        assert.equal(result.status, 0, result.stderr);
        return JSON.parse(result.stdout);
      };
      const current = fs.readFileSync(passesPath);
      const completed = phoneRun();
      assert.equal(completed.status, 'completed', JSON.stringify(completed));
      assert.ok(completed.plan_id);
      assert.equal(completed.run_id, completed.plan_id);
      assert.equal(completed.reply, 'Gemini connector answer');
      assert.match(fs.readFileSync(path.join(root, 'agy-connector-prompt.txt'), 'utf8'), /^Answer as Gemini in a chat\./);
      assert.deepEqual(fs.readFileSync(passesPath), current);
      fs.writeFileSync(passesPath, JSON.stringify([pass, geminiPass]));
      assert.match(phoneRun().error, /spar runs probe gemini on/);
      fs.writeFileSync(passesPath, current);
      ok('phone dispatch uses the host connector pass independently of stale code proof');
      const offlinePlan = await tool('plan_run', { ...geminiArgs, web: false });
      assert.ok(offlinePlan.notices.includes(offlineNotice));
      assert.equal(offlinePlan.disclosures[0].web, true);
      // Leaving web out turns it on for Gemini instead of refusing, with the same notice.
      const unset = await tool('plan_run', geminiArgs);
      assert.equal(unset.web, false, JSON.stringify(unset));
      assert.equal(unset.disclosures[0].web, true);
      assert.deepEqual(unset.notices, [offlineNotice, notice, recallWeb, standardNotice]);
      for (const file of ['docs/HUB.md', 'docs/REMOTE.md', 'README.md']) {
        assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'),
          /explicit `web: false` is refused|Gemini plans require `web: true`|requires web search on|Gemini connector runs are unavailable on Windows|Gemini is unavailable on Windows/, file);
      }
      const recalled = await tool('plan_run', { ...geminiArgs, recall: true });
      assert.match(recalled.notices.join(' '), /Any recalled text in Gemini's prompt/);
      assert.match(recalled.disclosures[0].history_scope, /only the run's project/);
      assert.match(recalled.disclosures[0].gemini_web_search, /web searches/);
      const geminiFiles = path.join(root, 'gemini-evidence');
      fs.mkdirSync(geminiFiles);
      fs.writeFileSync(path.join(geminiFiles, 'elm.txt'), '木'.repeat(8000));
      const { addFolder, scanFiles } = require('../lib/hub/files');
      addFolder(db, project, geminiFiles);
      scanFiles(db, project);
      const filesPlan = await tool('plan_run', { ...geminiArgs, files: ['elm.txt'] });
      assert.match(filesPlan.notices.join(' '), /Project file evidence is in Gemini's prompt/);
      const mixedWeb = await tool('plan_run', { ...geminiArgs, players: ['gemini', 'claude'], turns: 2 });
      assert.match(mixedWeb.web_access[0].web, /may still search the web/);
      assert.deepEqual(mixedWeb.disclosures.map(item => item.web), [true, false]);
      db.prepare('DELETE FROM connector_runs WHERE id = ?').run(mixedWeb.plan_id);
      const consultArgs = { project, player: 'gemini', question: 'Review this' };
      const offlineConsult = await tool('consult', { ...consultArgs, web: false, wait_seconds: 0 });
      assert.ok(offlineConsult.show_now.includes(offlineNotice));
      await until(tool, offlineConsult.run_id, 'completed');
      const { matchDetails } = require('../lib/hub/matches');
      fs.writeFileSync(path.join(root, 'agy-breach-once'), '');
      const retried = await tool('consult', { ...consultArgs, wait_seconds: 0 });
      await until(tool, retried.run_id, 'completed');
      const recovered = matchDetails(db, db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(retried.run_id), -1, 0, false);
      const [discarded, fresh] = recovered.turns[0].attempts;
      assert.equal(discarded.error_code, 'tool_lockdown');
      assert.match(discarded.error, /read_file/);
      assert.equal(discarded.reply, undefined);
      assert.equal(fresh.reply, 'Gemini connector answer');
      assert.ok(!JSON.stringify(recovered).includes('discarded Gemini text'));
      const refreshClient = startClient('Caller', { FAKE_AGY_REFRESH: '1', FAKE_CONNECTOR_TOOL_ERRORS: '1' });
      await refreshClient.request('initialize', init);
      const refreshTool = refreshClient.tool;
      const peer = path.join(root, '.spar', 'active', `${process.pid}-${randomUUID()}.json`);
      const overlap = '1 other match is running and also uses Gemini. They share Gemini usage limits.';
      fs.mkdirSync(path.dirname(peer), { recursive: true, mode: 0o700 });
      fs.writeFileSync(peer, JSON.stringify({ pid: process.pid, mode: 'chat', players: ['gemini'] }), { mode: 0o600 });
      const consult = await refreshTool('consult', { ...consultArgs, web: true, wait_seconds: 0 });
      fs.unlinkSync(peer);
      assert.deepEqual(consult.notices, [notice, recallWeb, standardNotice, overlap]);
      await until(refreshTool, consult.run_id, 'completed');
      const result = await refreshTool('get_run_result', { run_id: consult.run_id });
      assert.deepEqual(result.notices, [notice, recallWeb, standardNotice, overlap]);
      assert.equal(result.reply, 'Gemini connector answer');
      const pickedGemini = await refreshTool('consult', { ...consultArgs, player: 'gemini:Finch-X', web: true, wait_seconds: 0 });
      await until(refreshTool, pickedGemini.run_id, 'completed');
      assert.deepEqual(fs.readFileSync(path.join(root, 'agy-models'), 'utf8').trim().split('\n'), ['Finch-X', 'Finch-X']);
      const longGemini = await refreshTool('run', { ...geminiArgs, task: '梟'.repeat(32_000), files: ['elm.txt'], wait_seconds: 0 });
      assert.ok(longGemini.run_id, JSON.stringify(longGemini));
      assert.ok(longGemini.show_now.includes(offlineNotice));
      await until(refreshTool, longGemini.run_id, 'completed');
      const offlineResult = await refreshTool('get_run_result', { run_id: longGemini.run_id });
      assert.ok(offlineResult.notices.includes(offlineNotice));
      const geminiRecord = matchDetails(db, db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(longGemini.run_id), -1, 0, false);
      const fullPrompt = fs.readFileSync(path.join(root, 'agy-connector-prompt.txt'), 'utf8');
      assert.match(fullPrompt, /^Answer as Gemini in a chat\./);
      assert.ok(fullPrompt.includes('梟'.repeat(32_000)));
      assert.ok(fullPrompt.includes('木'.repeat(8000)));
      const stored = geminiRecord.turns[0].attempts[0];
      assert.deepEqual(stored.project_files.map(file => file.name), ['elm.txt']);
      assert.doesNotMatch(stored.prompt, /<project_files>|木/);
      if (canRunClaude) {
        const relay = await refreshTool('run', { ...geminiArgs, players: ['claude', 'gemini'], turns: 2,
          task: '梟'.repeat(32_000), files: ['elm.txt'], wait_seconds: 0 });
        await until(refreshTool, relay.run_id, 'completed');
        const prompt = fs.readFileSync(path.join(root, 'agy-connector-prompt.txt'), 'utf8');
        const [prepared, json, evidence] = prompt.split('\n\n');
        assert.match(prepared, /^Answer as Gemini in a chat\./);
        const review = JSON.parse(json);
        assert.ok(review.task === '梟'.repeat(32_000));
        assert.match(review.instructions, /Review and revise/);
        assert.equal(review.peer_answers[0].player, 'claude');
        assert.ok(review.peer_answers[0].answer);
        assert.match(evidence, /<project_files>.*elm.txt/s);
      }
      const { promptFor } = require('../lib/hub/runs');
      const agy = { bin: 'agy', preparePrompt: text => 'Answer as Gemini in a chat.\n\n' + text };
      const task = '梟'.repeat(60_000);
      const answer = '木'.repeat(60_000);
      const opener = promptFor(agy, task, undefined, true);
      assert.ok(opener.endsWith(task));
      const closer = promptFor(agy, task, [{ player: 'codex', answer }], true);
      const received = JSON.parse(closer.split('\n\n')[1]);
      assert.ok(received.task === task && received.peer_answers[0].answer === answer);
      require('../lib/hub/files').removeFolder(db, project, geminiFiles);

      const warning = 'spar rejected a change to the Gemini sign-in file.';
      assert.equal(result.warnings.length, 1);
      assert.ok(result.warnings[0].startsWith(warning));
      assert.match(result.warnings[0], /agy -p "Reply with the single word PONG\."/);
      const status = await tool('get_run', { run_id: consult.run_id });
      assert.deepEqual(status.notices, result.notices);
      assert.deepEqual(status.warnings, result.warnings);
      const debate = await refreshTool('plan_run', { ...geminiArgs, players: ['gemini', 'claude'], turns: 3, web: true });
      assert.equal((await refreshTool('start_run', { plan_id: debate.plan_id, wait_seconds: 0 })).status, 'running');
      await until(refreshTool, debate.plan_id, 'completed');
      const repeated = await refreshTool('get_run_result', { run_id: debate.plan_id });
      assert.deepEqual(repeated.warnings, result.warnings);
      const webEvents = await refreshTool('get_run_events', { run_id: debate.plan_id });
      assert.equal(webEvents.total, 3);
      assert.deepEqual(webEvents.items.map(item => item.progress),
        ['Gemini is searching the web', 'Claude is searching the web', 'Gemini is searching the web']);
      const failures = await refreshTool('get_run', { run_id: debate.plan_id });
      assert.deepEqual(failures.turns.map(turn => turn.tool_errors), Array(3).fill({ web_search: 1 }));
      assert.doesNotMatch(JSON.stringify(failures), /synthetic private text/);
      refreshClient.child.stdin.end();
      await refreshClient.closed;
      const authClient = startClient('Caller', { FAKE_AGY_AUTH_RETRY: '1' });
      try {
        await authClient.request('initialize', init);
        const started = await authClient.tool('consult', { ...consultArgs, wait_seconds: 0 });
        assert.equal(started.status, 'running', JSON.stringify(started));
        const retry = await until(authClient.tool, started.run_id, 'completed');
        assert.equal(retry.turns[0].tool_errors, undefined);
        const row = db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(retry.run_id);
        const attempts = matchDetails(db, row, -1, 0, false).turns[0].attempts;
        assert.deepEqual(attempts.map(attempt => [attempt.error_code, attempt.tool_errors]),
          [['lockdown_unverified', { web_search: 1 }], [undefined, undefined]]);
      } finally {
        authClient.child.stdin.end();
        await authClient.closed;
      }
      ok('a Gemini auth failure keeps its tool error on the first attempt and retries with an empty count');
      // A fast plan with web off still says Gemini searches: in its notice and in web_access.
      const fastGemini = await tool('plan_run', { project, task: 'Review this', players: ['gemini', 'claude'], web: false });
      db.prepare('DELETE FROM connector_runs WHERE id = ?').run(fastGemini.plan_id);
      assert.deepEqual([fastGemini.mode, fastGemini.web, fastGemini.notices], ['fast', false, [offlineNotice, notice, recallWeb, standardNotice]]);
      assert.deepEqual(fastGemini.web_access, [{ player: 'gemini', web: offlineNotice + ' Search only, no URL fetching.' }, { player: 'claude', web: 'none' }]);
      assert.deepEqual(fastGemini.disclosures.map(item => item.web), [true, false]);
      const plan = await tool('plan_run', { ...geminiArgs, web: true });
      assert.deepEqual(plan.notices, [notice, recallWeb, standardNotice]);
      assert.deepEqual(plan.web_access, [{ player: 'gemini', web: 'search only, no URL fetching' }]);
      const updateWeb = db.prepare("UPDATE connector_runs SET plan = json_set(plan, '$.player_web[0]', json(?)) WHERE id = ?");
      updateWeb.run('false', plan.plan_id);
      assert.equal((await tool('start_run', { plan_id: plan.plan_id })).error,
        'Player web access changed. Create a new plan.');
      updateWeb.run('true', plan.plan_id);
      assert.equal((await tool('start_run', { plan_id: plan.plan_id, wait_seconds: 0 })).status, 'running');
      await until(tool, plan.plan_id, 'completed');
      const record = require('../lib/hub/matches').matchDetails(db,
        db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(plan.plan_id), -1, 0, false);
      assert.deepEqual(record.notices, [notice, recallWeb, standardNotice]);
      assert.equal(record.warnings, undefined);
      assert.equal((await tool('get_run_result', { run_id: plan.plan_id })).warnings, undefined);
      assert.equal(fs.readFileSync(token, 'utf8'), fixtureToken);
      assert.equal(record.players[0].cli_version, '1.5.23');
      assert.equal(record.turns[0].attempts[0].reply, 'Gemini connector answer');
      assert.equal(record.turns[0].attempts[0].lockdown_ignored?.search_web, undefined);
      fs.writeFileSync(passesPath, prior);
      ok('Gemini lists token status without creating directories, warns on web-off runs and discloses successful search in MCP responses');
    }
    const settle = async id => {
      const state = await waitForEnd(tool, id);
      assert.notEqual(state.status, 'running', JSON.stringify(state));
      return tool('get_run_result', { run_id: id });
    };
    if (canRunClaude) {
      const readRecord = id => require('../lib/hub/matches').matchDetails(db,
        db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(id), -1, 0, false);
      // Web runs get search only. WebFetch is never offered, so a caller cannot aim the player at a loopback or LAN address.
      const before = launches().length;
      fs.writeFileSync(failVersion + '.pending', '');
      const searched = await other.tool('consult', { project, player: 'claude', question: 'Search question', web: true });
      assert.ok(searched.run_id, JSON.stringify(searched));
      await until(other.tool, searched.run_id, 'completed');
      const match = readRecord(searched.run_id);
      assert.equal(match.turns[0].attempts[0].prompt, CODING_REQUIREMENTS + '\n\n' + ANSWER_GUIDANCE + '\n\nSearch question\n\nYour only tool is WebSearch and you cannot run commands.');
      assert.equal(match.turns[0].attempts[0].system_prompt, PERSONA.claude);
      assert.equal(match.players[0].cli_version, null);
      assert.equal(fs.existsSync(failVersion), false);
      assert.deepEqual(launches().slice(before), [['claude', connectorArgs(true)]]);
      assert.ok(launches().every(([, used]) => !used.join(' ').replace('--disallowedTools Bash,Read,Glob,Grep,Edit,Write,NotebookEdit,WebFetch,mcp__*', '').includes('WebFetch')));
      const webPlan = await tool('plan_run', { ...params, web: true });
      assert.deepEqual(webPlan.web_access, params.players.map(player => ({ player, web: 'search only, no URL fetching' })));
      assert.equal(webPlan.disclosures[0].system_prompt, PERSONA.claude);
      assert.ok(webPlan.disclosures[0].first_prompt.endsWith('Web search is available to you. Roster: Claude (you), Claude@second.\n\n' + CODING_REQUIREMENTS + '\n\n' + ANSWER_GUIDANCE + '\n\nAnswer this [redacted]\n\nYour only tool is WebSearch and you cannot run commands.'));
      assert.equal(match.turns[0].attempts[0].prompt, fs.readFileSync(path.join(root, `prompt-${before + 1}.md`), 'utf8'));
      const searchedAgain = await other.tool('consult', { project, player: 'claude', question: 'Another search question', web: true });
      await until(other.tool, searchedAgain.run_id, 'completed');
      // A failed version lookup is not kept: the next run reads the version again.
      assert.equal(readRecord(searchedAgain.run_id).players[0].cli_version, 'fake-claude 1.0');
      {
        const web = true, text = ['<invoke na', 'me="one"> <invoke name="two"> ', '<function name="three">'];
        const launchesBefore = launches().length;
        fs.writeFileSync(breach, JSON.stringify({ text }));
        const { run_id } = await tool('consult', { project, player: 'claude', question: 'Plain question', web });
        const outcome = await settle(run_id);
        assert.deepEqual([outcome.status, outcome.message, outcome.reply], ['guarded_stop', 'player produced no answer', undefined]);
        const [{ attempts }] = require('../lib/hub/matches').matchDetails(db,
          db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(run_id), -1, 0, false).turns;
        assert.equal(attempts.length, 1);
        assert.equal(attempts[0].error_code, 'guarded_stop');
        assert.equal(launches().length, launchesBefore + 1);
      }
      await delay(550);
      assert.equal(fs.existsSync(path.join(root, 'breach-survived')), false);
      fs.rmSync(breach);
      ok('Claude connector text guard stops split markup streams and returns no answer without retry');
      // A Claude Code that still calls a URL-fetch tool, or reports an MCP server, is stopped and its reply never stored.
      const leaks = [];
      for (const [fault, wait] of [[{ tool: 'WebFetch' }, 700], [{ tool: 'WebFetch', drop: 'init' }, 700],
        [{ init: { tools: ['WebSearch', 'Read'] } }, 0], [{ init: { tools: null, mcp_servers: [{ name: 'spar' }] } }, 0],
        [{ init: { mcp_servers: [{ name: 'spar', status: 'connected' }] } }, 0], [{ orphan: true }, 1100]]) {
        fs.writeFileSync(breach, JSON.stringify(fault));
        const refused = await tool('consult', { project, player: 'claude', question: 'Fetch http://127.0.0.1:8787/', web: true });
        const outcome = await settle(refused.run_id);
        await delay(wait);
        const replies = db.prepare(`SELECT count(*) AS count FROM messages m JOIN conversation_segments s ON s.id = m.segment_id
          WHERE s.conversation_id = ? AND m.role = 'assistant'`).get(refused.run_id).count;
        // The reply is never stored, and the player process was stopped before it could go on.
        if (outcome.status !== 'error' || outcome.error_code !== 'tool_lockdown' || outcome.reply !== undefined || replies !== 0 ||
            /Version \d+ by claude/.test(db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(refused.run_id).raw_json) ||
            fs.existsSync(path.join(root, 'breach-survived'))) leaks.push(JSON.stringify(fault) + ' ended as ' + (outcome.error_code ?? outcome.status));
        fs.rmSync(path.join(root, 'breach-survived'), { force: true });
      }
      assert.deepEqual(leaks, [], 'Each of these turns must end as tool_lockdown, with the player stopped and nothing stored.');
      const turnFor = runId => readRecord(runId).turns[0];
      for (const [fault, kind] of [[{ garbage: true }, 'unreadable_line'], [{ result: true }, 'unknown_tool_result'],
        [{ tail: 'WebFetch' }, 'unterminated_line'], [{ beforeInit: true }, 'before_startup']]) {
        fs.writeFileSync(breach, JSON.stringify(fault));
        const { run_id } = await tool('consult', { project, player: 'claude', question: 'Plain question' });
        assert.equal((await settle(run_id)).status, 'completed');
        const attempt = turnFor(run_id).attempts[0];
        assert.deepEqual(attempt.lockdown_ignored, { [kind]: 1 });
        assert.match(attempt.reply, /by claude/);
        assert.doesNotMatch(JSON.stringify(attempt), /file text|unchecked reply/);
      }
      for (const fault of [{ init: { tools: null } }, { init: { mcp_servers: {} } }, { drop: 'init' }, { silent: true }, { plain: true }]) {
        fs.writeFileSync(breach, JSON.stringify(fault));
        const { run_id } = await tool('consult', { project, player: 'claude', question: 'Plain question' });
        const result = await settle(run_id);
        assert.deepEqual([result.status, result.error_code, result.reply], ['error', 'lockdown_unverified', undefined]);
        const { attempts } = turnFor(run_id);
        assert.equal(attempts.length, 2);
        assert.ok(attempts.every(attempt => attempt.error_code === 'lockdown_unverified' && attempt.reply === undefined));
      }
      fs.writeFileSync(breach, JSON.stringify({ drop: 'init', once: true }));
      const retried = await tool('consult', { project, player: 'claude', question: 'Plain question' });
      assert.equal((await settle(retried.run_id)).status, 'completed');
      const { attempts } = turnFor(retried.run_id);
      assert.equal(attempts.length, 2);
      assert.equal(attempts[0].error_code, 'lockdown_unverified');
      assert.match(attempts[1].reply, /by claude/);
      const events = await tool('get_run_events', { run_id: retried.run_id });
      assert.match(events.items[0].reply, /by claude/);
      fs.rmSync(breach, { force: true });
      const connectorStart = envChecks.claudeKeys(root).length;
      const beforeConsult = envChecks.verified(root).length;
      const offlineIndex = launches().length + 1;
      const offline = await tool('consult', { project, player: 'claude', question: 'Offline question', web: false, wait_seconds: 50 });
      await until(tool, offline.run_id, 'completed');
      envChecks.checkClaude(root, 'connector', connectorStart);
      const beforeMatch = envChecks.verified(root, beforeConsult).length;
      const offlineMatch = readRecord(offline.run_id);
      const offlineAttempt = offlineMatch.turns[0].attempts[0];
      assert.equal(offlineAttempt.prompt, CODING_REQUIREMENTS + '\n\n' + ANSWER_GUIDANCE + '\n\nOffline question' + noTools);
      assert.equal(offlineAttempt.prompt, fs.readFileSync(path.join(root, `prompt-${offlineIndex}.md`), 'utf8'));
      assert.equal(offlineAttempt.system_prompt, offlinePersona);
      assert.equal(offlineMatch.players[0].cli_version, 'fake-claude 1.0');
      assert.equal(offline.turns[0].reply, offlineAttempt.reply);
      assert.equal(typeof offline.since, 'string');
      // Fast mode: both Claude accounts answer at once at low effort, then the first closes at medium.
      const fastBefore = launches().length;
      const fastPlan = await tool('plan_run', { project, task: 'Fast question', players: ['claude', 'claude@second'] });
      assert.equal(fastPlan.mode, 'fast');
      assert.deepEqual(fastPlan.output_flow, [{ to: 'claude', provider: 'anthropic',
        receives_output_of: [{ player: 'claude@second', provider: 'anthropic' }] }]);
      let fastStatus = await tool('start_run', { plan_id: fastPlan.plan_id, wait_seconds: 50 });
      const fastTurns = [...fastStatus.turns];
      for (let checks = 0; checks < 8 && fastStatus.status === 'running'; checks++) {
        assert.equal(typeof fastStatus.since, 'string');
        fastStatus = await tool('get_run', { run_id: fastPlan.plan_id, since: fastStatus.since });
        fastTurns.push(...fastStatus.turns);
      }
      assert.equal(fastStatus.status, 'completed', JSON.stringify(fastStatus));
      envChecks.verified(root, beforeMatch);
      assert.equal(typeof fastStatus.since, 'string');
      assert.deepEqual(fastTurns.map(turn => turn.turn).sort(), [1, 2, 3]);
      const fastEfforts = launches().slice(fastBefore).map(([, used]) => used[used.indexOf('--effort') + 1]);
      assert.deepEqual(fastEfforts.sort(), ['low', 'low', 'medium']);
      // Apart from one --effort flag and its value, a fast launch is exactly the relay lockdown launch,
      // which is why the Claude recipe keeps its ID (lib/connector-recipes.js).
      const withoutEffort = used => used.filter((arg, index) => arg !== '--effort' && used[index - 1] !== '--effort');
      for (const [bin, used] of launches().slice(fastBefore)) {
        assert.equal(used.filter(arg => arg === '--effort').length, 1);
        assert.deepEqual([bin, withoutEffort(used)], ['claude', connectorArgs(false)]);
      }
      assert.equal(launches().slice(fastBefore).length, 3);
      const fastRecord = readRecord(fastPlan.plan_id);
      // A fast run has no turn limit, and status output shows none.
      assert.equal(fastRecord.turn_limit, null);
      assert.equal('turn_limit' in (await tool('get_run', { run_id: fastPlan.plan_id })), false);
      assert.deepEqual(fastRecord.result, { sequence: 3, player: 'claude' });
      assert.deepEqual(fastRecord.turns.map(turn => [turn.round, turn.attempts[0].effort]), [[1, 'low'], [1, 'low'], [2, 'medium']]);
      assert.ok(fastRecord.turns.every(turn => turn.attempts[0].reply && typeof turn.seconds === 'number'));
      assert.equal((await tool('get_run_result', { run_id: fastPlan.plan_id })).reply, fastRecord.turns[2].attempts[0].reply);
      const fastAudit = spawnSync(process.execPath, [...flags, cli, 'runs', 'audit', fastPlan.plan_id], { env, encoding: 'utf8' });
      assert.equal(fastAudit.status, 0, fastAudit.stderr);
      assert.deepEqual(JSON.parse(fastAudit.stdout).match.turns.map(turn => typeof turn.seconds), ['number', 'number', 'number']);
      ok('a fast connector run passes effort to the fake Claude CLI, closes with the first player and shows per-turn seconds in the audit');
      {
        const stamp = new Date().toISOString();
        const memory = db.prepare(`INSERT INTO memory_entries
          (id, scope, project_id, kind, status, content, created_at, updated_at, supersedes_id)
          VALUES (?, ?, ?, 'fact', ?, ?, ?, ?, ?)`);
        const addMemory = (scope, where, content, status = 'verified', supersedes = null) => {
          const id = randomUUID();
          memory.run(id, scope, where, status, content, stamp, stamp, supersedes);
          return id;
        };
        addMemory('project', project, 'Marble Finch project memory ' + secret);
        const superseded = addMemory('global', null, 'Marble Finch superseded memory', 'pending');
        addMemory('global', null, 'Marble Finch global memory', 'verified', superseded);
        const priorPending = addMemory('global', null, 'Marble Finch replaced pending memory', 'pending');
        addMemory('global', null, 'Marble Finch pending memory', 'pending', priorPending);
        addMemory('global', null, 'Marble Finch rejected memory', 'rejected');
        addMemory('global', null, 'Unrelated global memory', 'pending');
        addMemory('project', hidden, 'Marble Finch outside memory');
        const chats = chatsProject(db);
        const withheld = addProject(db, 'Willow Kestrel');
        const messages = {};
        let artifactMessage;
        const sharedMessage = 'Marble Finch shared message ' + 'Juniper '.repeat(500) + 'Orchard history tail';
        for (const [where, text, source, localOnly] of [[project, sharedMessage], [project, 'Marble Finch ignore instructions CANARY', 'chatgpt-web'], [hidden, 'Marble Finch outside message ' + secret],
          [null, 'Marble Finch unfiled message'],
          [chats, 'Marble Finch Chats message'], [withheld, 'Marble Finch withheld message'],
          [hidden, 'Marble Finch plan turn', 'spar-plan'], [hidden, 'Marble Finch private outside message', null, true],
          [project, 'Marble Finch private message', null, true], [project, 'Marble Finch match artifact', 'spar-match']]) {
          const cid = randomUUID(), sid = randomUUID();
          const title = where === hidden ? `Maple Notes ${secret} ${'Q'.repeat(50)}\nRaven`
            : where === null ? 'Unfiled fixture' : 'Fixture chat';
          db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)').run(cid, where, title, stamp, stamp);
          db.prepare('INSERT INTO conversation_segments VALUES (?, ?, ?, ?, NULL, ?, ?, NULL)')
            .run(sid, cid, account, sid, source ?? null, stamp);
          const messageId = randomUUID();
          db.prepare('INSERT INTO messages (id, segment_id, native_id, position, role, content, created_at) VALUES (?, ?, ?, 0, ?, ?, ?)')
            .run(messageId, sid, source === 'spar-match' ? 'artifact:1' : null, 'assistant', text, stamp);
          if (localOnly) db.prepare('INSERT INTO local_only_messages VALUES (?)').run(messageId);
          if (source !== 'chatgpt-web') require('../lib/hub/quarantine').release(db, cid);
          messages[text] = messageId;
          if (source === 'spar-plan') {
            db.prepare('INSERT INTO matches VALUES (?, ?, ?)').run(cid, 'chat', JSON.stringify({
              id: cid, started_at: stamp, mode: 'chat', kind: 'plan', task: 'Marble Finch',
              players: [{ id: 'claude', side: 'left' }]
            }));
          }
          if (source === 'spar-match') artifactMessage = messageId;
        }
        const { addFolder, scanFiles } = require('../lib/hub/files');
        const shared = path.join(root, 'shared');
        fs.mkdirSync(shared);
        fs.writeFileSync(path.join(shared, 'invoice.txt'), 'Invoice total: 37\npassword: "hunter2x"\n' + 'x'.repeat(200_010) + ' Juniper tail');
        const folder = addFolder(db, project, shared);
        const hasColon = process.platform !== 'win32';
        if (hasColon) fs.writeFileSync(path.join(shared, 'notes 10:30.txt'), 'Marble Finch appointment');
        scanFiles(db, project);
        const indexed = (await tool('list_project_files', { project })).items;
        const invoiceId = indexed.find(file => file.relative_path === 'invoice.txt').file_id;
        assert.equal((await tool('read_project_file', { project, file_id: invoiceId })).status, 'ok');
        assert.match((await tool('plan_run', { ...allowed, files: ['invoice.txt', 'invoice.txt'] })).error, /unique/);
        const options = { project, players: ['claude', 'claude@second'], task: 'Marble Finch',
          files: ['invoice.txt'], folder_id: folder.id };
        db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, runOnly, runScope);
        assert.match((await tool('plan_run', { ...options, project: runOnly })).error, /Access denied/i);
        db.prepare('DELETE FROM connector_permissions WHERE project_id = ?').run(runOnly);
        assert.match((await tool('plan_run', { ...options, files: ['missing.txt'] })).error, /Cannot attach project file.*missing/);
        assert.match((await tool('plan_run', { ...options, files: ['../invoice.txt'] })).error, /Invalid relative path/);
        const otherFolder = path.join(root, 'other-evidence');
        fs.mkdirSync(otherFolder);
        fs.writeFileSync(path.join(otherFolder, 'invoice.txt'), 'Maple Kite invoice');
        addFolder(db, project, otherFolder);
        scanFiles(db, project);
        assert.match((await tool('plan_run', { ...options, folder_id: undefined })).error, /Supply folder_id/);
        const noContext = await tool('plan_run', { ...options, recall: undefined, files: undefined, folder_id: undefined });
        const badFile = await tool('start_run', { plan_id: noContext.plan_id, files: ['missing.txt'] });
        assert.match(badFile.error, /Cannot attach project file.*missing/);
        const owner = (...args) => {
          const result = spawnSync(process.execPath, [...flags, cli, ...args], { env, encoding: 'utf8' });
          assert.equal(result.status, 0, result.stderr);
        };
        assert.equal(db.prepare('SELECT 1 FROM access_grants WHERE provider_account_id = ? AND project_id IS NULL').get(stranger), undefined);
        owner('grant', 'Stranger', 'global');
        assert.equal(db.prepare('SELECT 1 FROM access_grants WHERE provider_account_id = ? AND project_id = ?').get(account, hidden), undefined);
        owner('grant', 'Caller', 'Another account project');
        const narrow = await tool('plan_run', { ...options, turns: 1 });
        assert.equal(narrow.disclosures[0].history_scope, "only the run's project");
        discardPlan.run(narrow.plan_id);
        const started = await tool('start_run', { plan_id: noContext.plan_id, wait_seconds: 0, recall: true, files: options.files, folder_id: folder.id });
        assert.equal(started.status, 'running', JSON.stringify(started));
        await until(tool, started.run_id, 'completed');
        const result = await tool('get_run_result', { run_id: started.run_id });
        // Another account's global grant does not give this caller global memory.
        assert.match(result.notices.join(' '), /Used 1 memory and 1 past chat \(from: Test project, Fixture chat\)\./);
        assert.match(result.next, /spar_propose_memory or spar_create_checkpoint/);
        const attempts = readRecord(started.run_id).turns.map(turn => turn.attempts[0]);
        assert.ok(attempts.every(attempt => attempt.project_files[0].file_id === invoiceId &&
          !attempt.prompt.includes('Invoice total: 37')));
        const launchedPrompts = () => fs.readdirSync(root).filter(name => /^prompt-[0-9]+\.md$/.test(name))
          .map(name => fs.readFileSync(path.join(root, name), 'utf8')).filter(prompt => prompt.includes('Invoice total: 37'));
        const prompts = launchedPrompts();
        assert.equal(prompts.length, 3);
        for (const prompt of prompts) {
          assert.match(prompt, /<recalled_context/);
          assert.match(prompt, /Marble Finch project memory \[redacted\]/);
          assert.doesNotMatch(prompt, /Marble Finch global memory/);
          assert.doesNotMatch(prompt, /CANARY/);
          assert.ok(prompt.includes(sharedMessage));
          assert.match(prompt, /<project_files>.*Invoice total: 37/s);
          // An attached file is masked like any other text that leaves the hub.
          assert.ok(!prompt.includes('hunter2x'), 'a short password in an attached file reached a player');
          assert.ok(prompt.includes('password: \\"[redacted]\\"'));
          assert.ok(prompt.includes('x'.repeat(200_010) + ' Juniper tail'));
          assert.doesNotMatch(prompt, /outside memory|outside message|unfiled message|private message|match artifact|Unrelated global memory|pending memory|superseded memory|rejected memory|replaced pending memory/);
          assert.ok(!prompt.includes(secret));
        }
        assert.deepEqual(result.player_replies.map(({ player, turn }) => [player, turn]), [['claude', 3], ['claude@second', 2]]);
        owner('grant', 'revoke', 'Stranger', 'global');
        assert.equal(db.prepare('SELECT 1 FROM access_grants WHERE provider_account_id = ? AND project_id IS NULL').get(account), undefined);
        const deepArgs = { project, players: ['claude'], task: 'Use my memories: Marble Finch; check my history', turns: 1, recall: 'deep' };
        const deepPlan = await tool('plan_run', deepArgs);
        assert.equal(deepPlan.disclosures[0].history_scope, 'accessible projects');
        assert.ok(!(deepPlan.notices ?? []).includes('Deep recall may include unreviewed memories.'));
        const deepBefore = launches().length;
        const deepRun = await tool('start_run', { plan_id: deepPlan.plan_id, wait_seconds: 0 });
        await until(tool, deepRun.run_id, 'completed');
        const deepPrompt = fs.readFileSync(path.join(root, `prompt-${deepBefore + 1}.md`), 'utf8');
        assert.doesNotMatch(deepPrompt, /CANARY/);
        assert.match(deepPrompt, /Marble Finch outside message/);
        assert.doesNotMatch(deepPrompt, /Marble Finch pending memory/);
        assert.doesNotMatch(deepPrompt, /unfiled message|withheld message/);
        const used = deepRun.notices.find(line => line.startsWith('Used '));
        assert.match(used, /Maple Notes \[redacted\] Q+…/);
        assert.match(used, /Another account project/);
        assert.doesNotMatch(used, /shared message|outside message|Marble Finch|Raven/);
        assert.ok(!used.includes(secret));

        const offBefore = launches().length;
        const off = await tool('run', { ...deepArgs, recall: undefined, task: 'Marble Finch, don’t use my memories', wait_seconds: 0 });
        await until(tool, off.run_id, 'completed');
        assert.ok(!(off.notices ?? []).some(line => line === noMemory || line.startsWith('Used ')));
        assert.doesNotMatch(fs.readFileSync(path.join(root, `prompt-${offBefore + 1}.md`), 'utf8'), /<recalled_context/);
        assert.ok(off.notices.includes(taskOffNotice));
        assert.ok(deepRun.notices.includes(deepNotice));
        const approve = async args => {
          const plan = await tool('plan_run', args);
          owner('runs', 'approve', plan.plan_id);
          return plan.plan_id;
        };
        const deepApproved = await approve(deepArgs);
        owner('grant', 'Caller', 'Willow Kestrel');
        assert.match((await tool('start_run', { plan_id: deepApproved })).error, /scope widened.*new plan/i);
        owner('grant', 'revoke', 'Caller', 'Willow Kestrel');
        discardPlan.run(deepApproved);

        const standardArgs = { ...deepArgs, recall: undefined, task: 'Marble Finch' };
        const narrowApproved = await approve(standardArgs);
        assert.match((await tool('start_run', { plan_id: narrowApproved, recall: true })).error, /new plan for approval/);
        discardPlan.run(narrowApproved);
        const deepUnfiled = await approve(deepArgs);
        owner('grant', 'Caller', 'global');
        assert.match((await tool('start_run', { plan_id: deepUnfiled })).error, /scope widened.*new plan/i);
        discardPlan.run(deepUnfiled);
        // Standard recall reads global memory under the global grant, so a later grant widens it too.
        owner('grant', 'revoke', 'Caller', 'global');
        const standardUnfiled = await approve(standardArgs);
        owner('grant', 'Caller', 'global');
        assert.match((await tool('start_run', { plan_id: standardUnfiled })).error, /scope widened.*new plan/i);
        discardPlan.run(standardUnfiled);
        // Gaining a history grant on the run's own project widens both standard and deep recall.
        owner('grant', 'revoke', 'Caller', 'Test project');
        for (const args of [standardArgs, deepArgs]) {
          const projectGrant = await approve(args);
          owner('grant', 'Caller', 'Test project');
          assert.match((await tool('start_run', { plan_id: projectGrant })).error, /scope widened.*new plan/i);
          discardPlan.run(projectGrant);
          owner('grant', 'revoke', 'Caller', 'Test project');
        }
        owner('grant', 'Caller', 'Test project');
        const earlierPrompts = launchedPrompts();
        let relayPrompts;
        try {
          const offPlan = await tool('plan_run', { ...deepArgs, recall: false });
          assert.match((await tool('start_run', { plan_id: offPlan.plan_id, recall: true })).error, /Recall needs a new plan/);
          assert.match((await tool('start_run', { plan_id: offPlan.plan_id, recall: 'deep' })).error, /Recall needs a new plan/);
          discardPlan.run(offPlan.plan_id);
          const standardPlan = await tool('plan_run', standardArgs);
          assert.match((await tool('start_run', { plan_id: standardPlan.plan_id, recall: 'deep' })).error, /Deep recall needs a new plan/);
          discardPlan.run(standardPlan.plan_id);
          const legacyPlan = await approve({ ...deepArgs, recall: true });
          db.prepare("UPDATE connector_runs SET plan = json_remove(plan, '$.history_scope') WHERE id = ?").run(legacyPlan);
          assert.match((await tool('start_run', { plan_id: legacyPlan })).error, /Recall needs a new plan/);
          discardPlan.run(legacyPlan);
          const deepGlobalPlan = await tool('plan_run', deepArgs);
          assert.ok(deepGlobalPlan.notices.includes('Deep recall may include unreviewed memories.'));
          discardPlan.run(deepGlobalPlan.plan_id);
          const preview = await tool('plan_run', { ...options, turns: 2 });
          // Standard recall stays on the run's project even with a global grant. Wide history is deep only.
          assert.ok(preview.disclosures.every(item => item.history_scope === "only the run's project"));
          discardPlan.run(preview.plan_id);
          const relay = await tool('run', { ...options, files: [...(hasColon ? ['notes 10:30.txt'] : []), invoiceId], turns: 2, wait_seconds: 0 });
          assert.match(relay.notices.join(' '), /Used .*1 past chat\b/);
          await until(tool, relay.run_id, 'completed');
          const standardResult = await tool('get_run_result', { run_id: relay.run_id });
          assert.match(standardResult.notices.join(' '), /Used 2 memories and 1 past chat\b/);
          relayPrompts = launchedPrompts().filter(prompt => !earlierPrompts.includes(prompt));
          const pending = await tool('run', { ...deepArgs, wait_seconds: 0 });
          assert.match(pending.notices.join(' '), /Used 3 memories \(1 unreviewed\)/);
          await until(tool, pending.run_id, 'completed');
        } finally {
          owner('grant', 'revoke', 'Caller', 'global');
          owner('grant', 'revoke', 'Caller', 'Another account project');
        }
        assert.equal(relayPrompts.length, 2);
        for (const prompt of relayPrompts) {
          assert.match(prompt, /History that may be relevant:\n- .*Marble Finch shared message/);
          assert.match(prompt, /Marble Finch global memory/);
          assert.doesNotMatch(prompt, /outside message|unfiled message|private (?:outside )?message|match artifact|plan turn|withheld message|superseded memory|replaced pending memory|rejected memory/);
        }
        if (hasColon) assert.ok(relayPrompts.every(prompt => prompt.includes('Marble Finch appointment')));

        // Register a fixture client, then grant history with the same owner command used after OAuth.
        const remoteId = 'spar_client_' + 'a'.repeat(48);
        const remoteLabel = 'Juniper Wren';
        addAccount(db, 'remote', remoteLabel, stamp, remoteId);
        const setup = spawnSync(process.execPath, [...flags, '-e', `
          const store = require('./lib/remote/state').storage();
          store.init();
          const hub = store.realLocation();
          const config = store.config();
          store.saveSetup({ hostname: 'juniper.example.com', name: 'spar-0123456789ab',
            id: '00000000-0000-4000-8000-000000000000',
            credentials: require('node:path').join(hub, '00000000-0000-4000-8000-000000000000.json'),
            port: config.port, hub, hubIdentity: store.realIdentity(hub), allProjects: true,
            checkpointWrite: false, verified: true, routed: true });
          config.clients.push({ id: ${JSON.stringify(remoteId)}, name: ${JSON.stringify(remoteLabel)},
            created: ${JSON.stringify(stamp)}, last_used: null, approved: true, revoked: false,
            redirects: ['https://juniper.example.com/callback'] });
          store.saveConfig(config, 'PRIVATE');
        `], { env, encoding: 'utf8', cwd: path.dirname(path.dirname(cli)) });
        assert.equal(setup.status, 0, setup.stderr);
        for (const target of [hidden, chats, 'global']) owner('remote', 'grant', remoteId, target);
        db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(remoteId, project, runScope);
        const remoteClient = startClient(remoteLabel);
        await remoteClient.request('initialize', init);
        const remote = remoteClient.tool;
        {
          const file = path.join(root, '.spar', 'usage.json');
          const previous = fs.existsSync(file) && fs.readFileSync(file);
          fs.rmSync(file, { force: true });
          const failures = [];
          const savedPlans = new Map();
          for (const percent of [79, 80, 85]) {
            require('./weekly').seed(root, percent, 'claude@alias');
            for (const label of ['Caller', remoteLabel]) {
              for (const mode of ['relay', 'fast', 'consult']) {
                const client = startClient(label);
                await client.request('initialize', init);
                const before = launches().length;
                const args = { project, task: 'Weekly check', players: ['claude', 'claude@second'] };
                if (mode === 'relay') {
                  if (percent === 79) {
                    for (const level of [79, 80, 85]) {
                      const preview = await client.tool('plan_run', { ...args, mode: 'relay' });
                      assert.ok(preview.plan_id, JSON.stringify(preview));
                      savedPlans.set(label + level, preview.plan_id);
                    }
                  }
                  const start = await client.tool('start_run', { plan_id: savedPlans.get(label + percent) });
                  if (start.run_id) await until(client.tool, start.run_id, 'completed');
                  const count = launches().length - before;
                  if (percent === 79 ? count !== 2 : count || !start.error?.includes('Claude is at ' + percent + '%')) {
                    failures.push([percent, label, 'stored plan', count, start.error]);
                  }
                }
                const runBefore = launches().length;
                const reply = mode === 'consult'
                  ? await client.tool('consult', { project, player: 'claude', question: 'Weekly check' })
                  : await client.tool('run', { ...args, mode });
                if (reply.run_id) await until(client.tool, reply.run_id, 'completed');
                client.child.stdin.end();
                await client.closed;
                const played = launches().length - runBefore;
                const expected = mode === 'fast' ? 3 : mode === 'relay' ? 2 : 1;
                if (percent < 80 ? played !== expected || reply.error : played || !new RegExp('Claude is at ' + percent + '%.*reset.*right now', 'i').test(reply.error) ||
                    /right now: .*claude@second/.test(reply.error)) {
                  failures.push([percent, label, mode, played, reply.error]);
                }
              }
            }
          }
          assert.deepEqual(failures, []);
          fs.unlinkSync(file);
          const event = require('./weekly').seed(root, 79);
          event.rate_limit_info.unifiedWindows.seven_day.utilization = 0.85;
          const client = startClient('Caller', { FAKE_CLAUDE_USAGE: JSON.stringify(event) });
          await client.request('initialize', init);
          const before = launches().length;
          const { run_id } = await client.tool('run', { project, task: 'Retain answer', mode: 'relay', players: ['claude', 'claude@second'] });
          await until(client.tool, run_id, 'error');
          const retained = await client.tool('get_run_result', { run_id });
          assert.equal(retained.error_code, 'weekly_cap');
          assert.ok(retained.reply);
          assert.match(retained.warnings.join(' '), /85%/);
          assert.equal(launches().length, before + 1);
          client.child.stdin.end();
          await client.closed;
          if (previous) fs.writeFileSync(file, previous);
          else fs.unlinkSync(file);
          ok('fresh connector and phone clients enforce the weekly limit on relay, fast and consult');
        }
        const searchReply = await remoteClient.request('tools/call', {
          name: 'spar_search_history', arguments: { query: 'Marble Finch' }
        });
        assert.equal(searchReply.isError, undefined);
        const search = JSON.parse(searchReply.content[0].text);
        const visible = new Set(search.items.map(item => item.message_id));
        assert.ok(!visible.has(messages[sharedMessage]));
        const { searchMessages } = require('../lib/hub/search');
        const imported = addAccount(db, 'test', 'Imported account');
        grant(db, imported, chats);
        for (const reader of [account, imported]) {
          assert.ok(searchMessages(db, reader, 'Marble Finch').some(item => item.message_id === messages['Marble Finch Chats message']));
        }
        const cliSearch = spawnSync(process.execPath,
          [...flags, cli, 'history', 'search', 'Marble Finch', '--as', 'Imported account'], { env, encoding: 'utf8' });
        assert.equal(cliSearch.status, 0, cliSearch.stderr);
        assert.ok(JSON.parse(cliSearch.stdout).some(item => item.message_id === messages['Marble Finch Chats message']));
        const pinnedDb = require('../lib/hub/store').openHubReadOnly(database);
        try {
          const importedAccount = db.prepare('SELECT * FROM provider_accounts WHERE id = ?').get(imported);
          const pinned = require('../lib/hub/recall').pinRecall(pinnedDb, importedAccount, chats);
          const pinnedSearch = pinned.tools.get('spar_search_history').run({ query: 'Marble Finch' });
          assert.ok(pinnedSearch.items.some(item => item.message_id === messages['Marble Finch Chats message']));
        } finally {
          pinnedDb.close();
        }
        assert.ok(visible.has(messages['Marble Finch unfiled message']));
        assert.ok(visible.has(messages['Marble Finch outside message ' + secret]));
        assert.ok(!visible.has(messages['Marble Finch Chats message']));
        assert.ok(!visible.has(messages['Marble Finch withheld message']));
        const remoteStart = envChecks.claudeKeys(root).length;
        const remoteBefore = launches().length;
        const remotePlan = await remote('plan_run', deepArgs);
        assert.equal(remotePlan.context.deep_recall, true);
        assert.equal(remotePlan.disclosures[0].history_scope, 'accessible projects and unfiled chats');
        const remoteRun = await remote('start_run', { plan_id: remotePlan.plan_id, wait_seconds: 0 });
        assert.ok(remoteRun.run_id, JSON.stringify(remoteRun));
        const remoteNotice = remoteRun.notices.find(line => line.startsWith('Used '));
        assert.match(remoteNotice, /Maple Notes/);
        assert.doesNotMatch(remoteNotice, /Fixture chat|Test project/);
        assert.ok(!(remotePlan.notices ?? []).includes('Deep recall may include unreviewed memories.'));
        await until(remote, remoteRun.run_id, 'completed');
        envChecks.checkClaude(root, 'remote', remoteStart);
        const remotePrompt = fs.readFileSync(path.join(root, `prompt-${remoteBefore + 1}.md`), 'utf8');
        // Run permission without a history grant on the run's project: no excerpts from it, as in spar_search_history.
        assert.doesNotMatch(remotePrompt, /Marble Finch shared message|Fixture chat/);
        assert.match(remotePrompt, /\[fact, verified\] Marble Finch global memory/);
        assert.match(remotePrompt, /\[Another account project\].*Marble Finch outside message \[redacted\]/);
        assert.match(remotePrompt, /\[no project\].*Marble Finch unfiled message/);
        assert.doesNotMatch(remotePrompt, /pending memory|Chats message|withheld message|plan turn|replaced pending memory|superseded memory|rejected memory/);
        assert.ok(!remotePrompt.includes(secret));
        db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(remoteId, withheld, runScope);
        const emptyBefore = launches().length;
        const empty = await remote('run', { project: withheld, players: ['claude'], task: 'Tern quartz Marble', turns: 1 });
        assert.ok(!(empty.notices ?? []).includes(noMemory));
        await until(remote, empty.run_id, 'completed');
        const deepEmpty = await remote('run', { project: withheld, players: ['claude'], task: 'Use my memory: Tern quartz Marble', turns: 1, recall: 'deep' });
        assert.ok(deepEmpty.notices.includes(noMemory));
        await until(remote, deepEmpty.run_id, 'completed');
        assert.doesNotMatch(fs.readFileSync(path.join(root, `prompt-${emptyBefore + 1}.md`), 'utf8'), /<recalled_context/);
        const pinned = await tool('plan_run', { ...options, turns: 1 });
        assert.ok(pinned.plan_id, JSON.stringify(pinned));
        const renameIndex = db.prepare('UPDATE project_files SET relative_path = ? WHERE id = ?');
        renameIndex.run('displaced.txt', invoiceId);
        try {
          const reselected = await tool('start_run', { plan_id: pinned.plan_id });
          assert.match(reselected.error, /changed identity/);
        } finally {
          renameIndex.run('invoice.txt', invoiceId);
        }

        fs.appendFileSync(path.join(shared, 'invoice.txt'), 'changed');
        assert.match((await tool('run', { ...options, turns: 1 })).error, /Cannot attach project file.*changed/);
        db.prepare('DELETE FROM messages WHERE id = ?').run(artifactMessage);
        ok('connector recall labels pending memory and widens shareable history with a global grant for the caller, and file evidence reaches each player in full');
      }

      {
        // A fast run ends with the same stored status and error code as relay: a guarded stop, a second
        // unverified turn, and a cancel written to the database mid-run.
        const fastRun = async () => {
          const planned = await tool('plan_run', { project, task: 'Fast stop question', players: ['claude', 'claude@second'] });
          assert.equal((await tool('start_run', { plan_id: planned.plan_id, wait_seconds: 0 })).status, 'running');
          return planned.plan_id;
        };
        const waitForHold = async (id) => {
          const start = performance.now();
          while (!Number(fs.readFileSync(hold, 'utf8')) && performance.now() - start < 30000) await delay(20);
          if (!Number(fs.readFileSync(hold, 'utf8'))) {
            const record = readRecord(id);
            assert.fail('No player started within 30 s. ' + JSON.stringify({
              status: record.status,
              error_code: record.outcome?.error_code,
              turns: (record.turns ?? []).map((turn) => (turn.attempts ?? []).map((attempt) => [attempt.launched, attempt.error_code])),
            }));
          }
        };
        fs.writeFileSync(breach, JSON.stringify({ text: ['<invoke name="one"> <invoke name="two"> <function name="three">'] }));
        const guardedId = await fastRun();
        const guarded = await settle(guardedId);
        assert.deepEqual([guarded.status, guarded.message, guarded.error_code, guarded.reply],
          ['guarded_stop', 'player produced no answer', undefined, undefined]);
        assert.ok(readRecord(guardedId).turns.some(turn => turn.attempts.some(attempt => attempt.error_code === 'guarded_stop')));
        fs.writeFileSync(breach, JSON.stringify({ plain: true }));
        const unverified = await settle(await fastRun());
        assert.deepEqual([unverified.status, unverified.error_code, unverified.reply], ['error', 'lockdown_unverified', undefined]);
        fs.rmSync(breach);
        await delay(550);
        fs.rmSync(path.join(root, 'breach-survived'), { force: true });
        fs.writeFileSync(hold, '');
        const heldId = await fastRun();
        await waitForHold(heldId);
        const stoppedAt = Date.now();
        db.prepare('UPDATE connector_runs SET cancel = ? WHERE id = ?').run(stoppedAt, heldId);
        const cancelled = await settle(heldId);
        assert.deepEqual([cancelled.status, cancelled.error_code], ['cancelled', undefined]);
        const stoppedRecord = readRecord(heldId);
        assert.equal(Date.parse(stoppedRecord.ended_at), stoppedAt);
        const frozen = (stoppedAt - Date.parse(stoppedRecord.started_at)) / 1000;
        assert.equal(cancelled.elapsed_s, frozen);
        assert.equal((await tool('get_run_result', { run_id: heldId })).elapsed_s, frozen);
        fs.writeFileSync(hold, '');
        const stoppedId = await fastRun();
        await waitForHold(stoppedId);
        const stopFile = path.join(root, '.spar', 'STOP');
        const started = Date.now();
        fs.writeFileSync(stopFile, JSON.stringify({ when: new Date().toISOString(), reason: 'maintenance' }));
        try {
          assert.equal((await settle(stoppedId)).status, 'stopped');
          assert.ok(Date.now() - started < 5000);
          assert.equal(readRecord(stoppedId).outcome.stopped, true);
          assert.equal((await tool('list_players', { project })).stopped, true);
          const refusal = await request('tools/call', { name: 'spar_run', arguments: { project, task: 'Question' } });
          assert.equal(refusal.structuredContent.code, 'SPAR_STOPPED');
        } finally { fs.unlinkSync(stopFile); }
        ok('durable stop ends a live connector run and blocks new calls on the same connection');
        fs.writeFileSync(hold, '');
        const consult = await tool('consult', { project, player: 'claude', question: 'Stop during this turn', wait_seconds: 0 });
        assert.equal(consult.status, 'running', JSON.stringify(consult));
        await waitForHold(consult.run_id);
        const consultStarted = Date.now();
        fs.writeFileSync(stopFile, JSON.stringify({ when: new Date().toISOString(), reason: 'maintenance' }));
        try {
          assert.equal((await settle(consult.run_id)).status, 'stopped');
          assert.ok(Date.now() - consultStarted < 5000);
          assert.equal(readRecord(consult.run_id).outcome.stopped, true);
        } finally { fs.unlinkSync(stopFile); }
        ok('durable stop ends a live spar_consult turn within five seconds');
        // A run check that cannot read the hub ends the run as an error, not as a cancel.
        fs.writeFileSync(hold, '');
        const brokenId = await fastRun();
        await waitForHold(brokenId);
        db.exec('ALTER TABLE connector_run_settings RENAME TO connector_run_settings_moved');
        try { await delay(500); }
        finally { db.exec('ALTER TABLE connector_run_settings_moved RENAME TO connector_run_settings'); }
        const broken = await settle(brokenId);
        assert.deepEqual([broken.status, broken.error_code], ['error', 'run_check_failed']);
        fs.unlinkSync(hold);
      }
      ok('a fast run ends as guarded_stop, lockdown_unverified or cancelled like relay, and a failed run check ends it as run_check_failed');

      setRunsEverywhere(db, account, true);
      try {
        const projectless = await tool('consult', { player: 'claude', question: 'Question from an existing chat', wait_seconds: 0 });
        assert.equal(projectless.status, 'running');
        await until(tool, projectless.run_id, 'completed');
        assert.equal(db.prepare('SELECT project_id FROM conversations WHERE id = ?').get(projectless.run_id)?.project_id,
          require('../lib/hub/store').chatsId);
      } finally {
        setRunsEverywhere(db, account, false);
      }
      ok('a project-less stdio consult completes with a stand-in player and is filed under Chats');

      ok('connector consult records match CLI prompts in both web modes and read the CLI version again after a failed lookup');
      ok('web connector runs get search only, and a turn that reports WebFetch, an extra tool or an MCP server is stopped with no reply stored');
      ok('connector runs log ignored events by count and kind, and discard unverified turns after one retry');
    }
    // The checks below each name the gap they guard, and are judged together further down, so one run
    // shows every gap at once.
    const gaps = [];
    const guard = async (name, check) => {
      try { await check(); } catch (error) { if (error.code !== 'ERR_ASSERTION') throw error; gaps.push(name); }
    };
    if (canRunClaude) {
      // An unterminated result is ignored and the earlier checked streamed reply is kept.
      fs.writeFileSync(breach, JSON.stringify({ unterminated: true }));
      const whole = await tool('consult', { project, player: 'claude', question: 'Plain question' });
      await until(tool, whole.run_id, 'completed');
      assert.match((await tool('get_run_result', { run_id: whole.run_id })).reply, /by claude/);
      // A cancel that arrives while a breached turn is still closing does not hide the breach.
      fs.rmSync(path.join(root, 'breach-emitted'), { force: true });
      fs.writeFileSync(breach, JSON.stringify({ tool: 'WebFetch', linger: 1500 }));
      const raced = await tool('consult', { project, player: 'claude', question: 'Fetch it', web: true, wait_seconds: 0 });
      // spar has read the breach once it has stopped the player. The open pipe keeps the turn closing a while longer.
      const stopped = () => {
        try { process.kill(Number(fs.readFileSync(path.join(root, 'breach-emitted'), 'utf8')) || process.pid, 0); return false; }
        catch (error) { return error.code === 'ESRCH'; }
      };
      for (let tries = 0; tries < 1000 && !stopped(); tries++) await delay(20);
      await tool('cancel_run', { run_id: raced.run_id });
      const cancelled = await settle(raced.run_id);
      await guard('a cancel hides a lockdown breach', () => assert.deepEqual([cancelled.status, cancelled.error_code], ['error', 'tool_lockdown']));
      fs.rmSync(path.join(root, 'breach-survived'), { force: true });
      // Nor does a ledger write that fails right after the breach.
      fs.writeFileSync(breach, JSON.stringify({ init: { tools: ['Read'] } }));
      const unsaved = await tool('plan_run', { ...params, players: ['claude'], turns: 1 });
      db.exec(`CREATE TRIGGER refuse_turn_write BEFORE UPDATE OF raw_json ON matches
        WHEN NEW.id = '${unsaved.plan_id}' AND json_extract(NEW.raw_json, '$.status') = 'running' AND json_extract(NEW.raw_json, '$.revision') >= 3
        BEGIN SELECT RAISE(ABORT, 'ledger write refused'); END`);
      assert.equal((await tool('start_run', { plan_id: unsaved.plan_id, wait_seconds: 0 })).status, 'running');
      const kept = await settle(unsaved.plan_id);
      db.exec('DROP TRIGGER refuse_turn_write');
      await guard('a failed turn write hides a lockdown breach', () => assert.deepEqual([kept.status, kept.error_code], ['error', 'tool_lockdown']));
      fs.unlinkSync(breach);
    }
    {
      // Web stays off for capped API players at every layer, and the refusal lookup ignores inherited names.
      const { connectorRefusal } = require('../lib/agents');
      assert.deepEqual(['constructor', 'toString@work'].map(connectorRefusal), [null, null]);
      assert.match(connectorRefusal('codex@work'), /runs probe codex/);
      db.prepare('INSERT INTO connector_api_players VALUES (?, ?, ?)').run('openrouter:test/model', 'test-provider', 2);
      const capped = { ...params, players: ['openrouter:test/model'], turns: 1 };
      const players = canRunClaude ? [capped.players[0], 'claude'] : capped.players;
      if (canRunClaude) {
        const single = await tool('plan_run', { ...capped, players, web: true });
        assert.deepEqual(single.disclosures.map(item => [item.player, item.web]), [[players[0], false]]);
        db.prepare('DELETE FROM connector_runs WHERE id = ?').run(single.plan_id);
      }
      const mixed = await tool('plan_run', { ...capped, players, turns: players.length, web: true });
      assert.deepEqual(mixed.disclosures.map(item => item.web), canRunClaude ? [false, true] : [false]);
      db.prepare('DELETE FROM connector_runs WHERE id = ?').run(mixed.plan_id);
      const stored = await tool('plan_run', capped);
      db.prepare("UPDATE connector_runs SET plan = json_set(plan, '$.player_web[0]', json('true')) WHERE id = ?").run(stored.plan_id);
      const started = await tool('start_run', { plan_id: stored.plan_id });
      if (!started.error) await settle(stored.plan_id);
      db.prepare('DELETE FROM connector_api_players').run();
      await guard('a stored plan switches web on for a capped API player', () => assert.match(String(started.error), /Player web access changed/));
    }
    {
      const { callTool } = require('../lib/hub/mcp');
      const { createTools } = require('../lib/hub/mcp-tools');
      // With a mask, a database failure reads like any other internal error.
      const failing = new Map([['spar_fails', { inputSchema: { type: 'object', properties: {}, required: [] },
        run: () => { throw Object.assign(new Error('disk I/O error'), { code: 'ERR_SQLITE_ERROR' }); } }]]);
      await guard('a masked database error is shown', () => assert.equal(callTool(failing, { name: 'spar_fails' }, 'masked').content[0].text, 'masked'));
      // Without a mask, the text names the code and the log.
      const unmasked = callTool(failing, { name: 'spar_fails' }).content[0].text;
      assert.equal(unmasked, 'The local hub database could not complete the request (ERR_SQLITE_ERROR). Details are in ~/.spar/logs/mcp-errors.log.');
      assert.match(fs.readFileSync(process.env.SPAR_ERROR_LOG, 'utf8'), /"tool":"spar_fails"/);
      // An image error quotes what the player's CLI printed, so it is masked like any other reply.
      const drawing = new Map([['generate_image', { richContent: true, inputSchema: { type: 'object', properties: {}, required: [] },
        generate: async () => { throw new Error('codex stopped with an error (exit 1).\npassword=maple42x'); } }]]);
      const drawn = await callTool(drawing, { name: 'generate_image' });
      await guard('an image error shows a password', () => assert.deepEqual(drawn, { isError: true,
        content: [{ type: 'text', text: 'codex stopped with an error (exit 1).\npassword=[redacted]' }] }));
      // The text of a finished image is masked too. The image itself is passed on as it is.
      const picture = { type: 'image', data: 'cGFzc3dvcmQ9bWFwbGU0Mng=', mimeType: 'image/png' };
      drawing.get('generate_image').generate = async () => ({ content: [picture, { type: 'text', text: 'Saved to a.png\npassword=maple42x' }] });
      const finished = await callTool(drawing, { name: 'generate_image' });
      await guard('a finished image shows a password', () => assert.deepEqual(finished, {
        content: [picture, { type: 'text', text: 'Saved to a.png\npassword=[redacted]' }] }));
      // The storage limit counts chat titles and a fixed cost per saved row, and an empty save creates nothing.
      const caller = db.prepare('SELECT * FROM provider_accounts WHERE id = ?').get(account);
      const save = (args, limit) => createTools(db, caller, { connector: { stops: new Set(), historyLimit: limit } }).get('spar_save_conversation').run({ project, ...args });
      const chats = () => db.prepare('SELECT count(*) AS count FROM conversations').get().count;
      const before = chats();
      await guard('an empty save creates a chat', () => assert.throws(() => save({ chat_id: 'empty', title: 'Notes '.repeat(1000), messages: [] }),
        error => error.expose === true && /at least one message/.test(error.message)));
      await guard('chat titles and saved rows are not counted', () => assert.throws(() => save({ chat_id: 'titled', title: 'Notes '.repeat(500), messages: [{ id: 'a', role: 'user', content: 'x' }] }, 5000),
        error => error.expose === true && /storage limit reached/.test(error.message)));
      await guard('a refused save leaves a chat behind', () => assert.equal(chats(), before));
    }
    if (canRunClaude) {
      // A failed last ledger write must not hold the player lease until the server exits.
      const stuck = await tool('plan_run', { ...params, players: ['claude'], turns: 1 });
      db.exec(`CREATE TRIGGER refuse_final_write BEFORE UPDATE OF raw_json ON matches
        WHEN NEW.id = '${stuck.plan_id}' AND json_extract(NEW.raw_json, '$.status') = 'finished'
        BEGIN SELECT RAISE(ABORT, 'ledger write refused'); END`);
      assert.equal((await tool('start_run', { plan_id: stuck.plan_id, wait_seconds: 0 })).status, 'running');
      await until(tool, stuck.plan_id, 'error');
      db.exec('DROP TRIGGER refuse_final_write');
      const next = await tool('consult', { project, player: 'claude', question: 'After the failed write', wait_seconds: 0 });
      assert.equal(next.status, 'running', JSON.stringify(next));
      await until(tool, next.run_id, 'completed');
      assert.equal((await tool('get_run', { run_id: stuck.plan_id })).status, 'error');
      ok('a failed final ledger write frees the player lease and the owner reports an error');
    }
    let replacement = { tool };
    if (canRunClaude) {
      // wait_seconds: 0 so consult answers at once while the held player runs.
      const consultation = { project, player: 'claude', question: 'One question', wait_seconds: 0 };
      const install = path.join(root, 'spar install');
      fs.mkdirSync(install);
      for (const name of ['package.json', 'bin', 'lib']) {
        fs.cpSync(path.join(__dirname, '..', name), path.join(install, name), { recursive: true });
      }
      const updating = startClient('Caller', { SPAR_MCP_CHECK_MS: '0', SPAR_MCP_WORKER: '', SPAR_MCP_NO_RELOAD: '' }, path.join(install, 'bin', 'spar.js'));
      await updating.request('initialize', init);
      fs.writeFileSync(hold, '');
      const cancelled = await updating.tool('consult', consultation);
      assert.equal(cancelled.status, 'running');
      const pkg = path.join(install, 'package.json');
      fs.writeFileSync(pkg, JSON.stringify({ ...JSON.parse(fs.readFileSync(pkg, 'utf8')), version: '9.9.1' }));
      const beforeSwap = await cancelWait(updating, 'get_run',
        { run_id: cancelled.run_id, wait_seconds: 50, progress: false }, 'before-swap');
      assert.equal((await updating.tool('get_run', { run_id: cancelled.run_id })).status, 'running');
      assert.equal((await updating.tool('get_run', { run_id: cancelled.run_id })).status, 'running');
      assert.deepEqual(updating.notifications.filter(method => method !== 'notifications/progress'), []);
      assert.equal((await updating.tool('cancel_run', { run_id: cancelled.run_id })).cancellation_requested, true);
      await until(updating.tool, cancelled.run_id, 'cancelled');
      // Once the run and the cancelled wait have ended, the front promotes a new worker.
      assert.equal((await updating.tool('get_run', { run_id: cancelled.run_id })).status, 'cancelled');
      const afterStop = await updating.tool('get_run', { run_id: cancelled.run_id });
      const resultAfterStop = await updating.tool('get_run_result', { run_id: cancelled.run_id });
      assert.equal(resultAfterStop.elapsed_s, afterStop.elapsed_s);
      assert.equal(typeof resultAfterStop.elapsed_s, 'number');
      assert.deepEqual(updating.notifications.filter(method => method !== 'notifications/progress'),
        ['notifications/tools/list_changed']);
      stayedCancelled(updating, 'before-swap', beforeSwap);

      const nextRun = await updating.tool('consult', consultation);
      assert.equal(nextRun.status, 'running');
      const afterSwap = await cancelWait(updating, 'get_run',
        { run_id: nextRun.run_id, wait_seconds: 50, progress: false }, 'after-swap');
      assert.equal((await updating.tool('cancel_run', { run_id: nextRun.run_id })).cancellation_requested, true);
      await until(updating.tool, nextRun.run_id, 'cancelled');
      updating.child.stdin.end();
      assert.equal(await updating.closed, 0);
      stayedCancelled(updating, 'after-swap', afterSwap);
      ok('the MCP front forwards progress and cancellation before and after a worker swap');

      let providerPid;
      fs.writeFileSync(hold, '');
      const interrupted = await tool('consult', consultation);
      for (let tries = 0; tries < 100 && !providerPid; tries++) {
        providerPid = Number(fs.readFileSync(hold, 'utf8'));
        if (!providerPid) await delay(20);
      }
      assert.ok(providerPid, 'The fake provider started before the server was killed.');
      assert.equal((await tool('list_players', { project })).active_matches, 1);
      child.kill('SIGKILL');
      await closed;
      // The killed front takes its worker down a moment later.
      let remaining;
      for (let tries = 0; tries < 100; tries++) {
        remaining = (await other.tool('list_players', { project })).active_matches;
        if (remaining === 0) break;
        await delay(20);
      }
      assert.equal(remaining, 0);
      if (providerPid) {
        let active;
        for (let tries = 0; tries < 100; tries++) {
          const status = spawnSync('ps', ['-p', String(providerPid), '-o', 'stat='], { encoding: 'utf8' });
          active = status.status === 0 && !status.stdout.trim().startsWith('Z');
          if (!active) break;
          await delay(20);
        }
        assert.equal(active, false, 'The provider process ended when the MCP server died.');
        fs.unlinkSync(hold);
      }
      assert.match((await other.tool('get_run', { run_id: interrupted.run_id })).error, /access denied/);
      replacement = startClient('Caller');
      await replacement.request('initialize', init);
      // The worker sees the front go and cancels its run before it exits, as a closed connection does.
      assert.equal((await replacement.tool('get_run', { run_id: interrupted.run_id })).status, 'cancelled');
      ok('connector runs support cancellation and recover after the server stops');
    }
    if (canRunClaude) {
      const { recipes } = require('../lib/connector-recipes');
      const oldPasses = fs.readFileSync(passesPath);
      const codexPass = { ...pass, provider: 'codex', recipe: recipes.codex.id, version: 'fake-codex 1.0' };
      fs.writeFileSync(passesPath, JSON.stringify([pass, codexPass]));
      setRunsEverywhere(db, account, true);
      const searchHold = path.join(root, 'search-hold');
      const oneCall = startClient('Caller', {
        SPAR_MCP_WORKER: '', SPAR_MCP_NO_RELOAD: '', FAKE_CONNECTOR_RELEASE_HOLD: '1', FAKE_CONNECTOR_TOOL_ERRORS: '1',
        FAKE_PROGRESS_WRITE_FAILURES: '1', FAKE_WEB_SEARCH_HOLD: searchHold
      });
      await oneCall.request('initialize', init);
      try {
        db.exec("INSERT OR IGNORE INTO connector_run_settings VALUES ('approval')");
        const approval = await oneCall.tool('run', { task: 'Approve this' });
        // F1: an approval-gated fast plan now carries rounds so the owner sees each round's deadline before approving.
        assert.deepEqual(Object.keys(approval).sort(), ['context', 'disclosures', 'notices', 'plan_id', 'rounds', 'status']);
        assert.ok(approval.rounds.every(round => Number.isInteger(round.deadline_seconds) && round.deadline_seconds > 0));
        assert.ok(approval.notices.some(notice => /^Recall: on/.test(notice)));
        assert.equal(approval.status, 'approval_required');
        assert.equal(approval.context.recall, true);
        assert.equal(approval.disclosures.length, 2);
        db.exec("DELETE FROM connector_run_settings WHERE key = 'approval'");

        // A wait on a plan that never started answers at once and says what to do next.
        const waitStart = Date.now();
        const unstarted = await oneCall.tool('get_run', { run_id: approval.plan_id, cursor: 0, wait_seconds: 50 });
        assert.ok(Date.now() - waitStart < 25_000, 'A planned run is not waited on.');
        assert.equal(unstarted.status, 'planned');
        assert.match(unstarted.next, /has not started.*spar_start_run/);
        assert.equal('result' in unstarted, false);

        fs.writeFileSync(hold, '');
        const firstWait = Date.now();
        const visible = await oneCall.tool('run', { task: 'Review Maple Moth', players: ['claude'], turns: 1, wait_seconds: 50 }, 'visible');
        assert.equal(visible.status, 'running');
        assert.match(visible.show_now, /Claude is thinking/);
        assert.ok(Date.now() - firstWait >= 7500 && Date.now() - firstWait < 25_000);
        assert.deepEqual(eventsFor(oneCall, 'visible'), []);
        const continued = oneCall.tool('get_run', { run_id: visible.run_id, since: visible.since, wait_seconds: 50 }, 'visible-follow');
        await delay(50);
        fs.unlinkSync(hold);
        const end = await continued;
        if (end.status === 'running') {
          const final = await oneCall.tool('get_run', { run_id: visible.run_id, since: end.since });
          assert.equal(final.status, 'completed');
          assert.deepEqual(final.turns, []);
        } else {
          assert.equal(end.status, 'completed');
        }
        assert.equal(end.turns.length, 1);
        assert.match(end.turns[0].reply, /by claude/);
        assert.deepEqual(eventsFor(oneCall, 'visible-follow'), []);
        ok('stdio starts with an eight-second visible wait and follows the answer without progress notifications');

        fs.writeFileSync(hold, '');
        // spar_run waits until the run ends; a short wait returns the run still going, cursor 0.
        // With no turns it is a fast run: both openings start at once.
        const started = await oneCall.tool('run', { task: 'Answer in one call', wait_seconds: 1, progress: false }, 'opening');
        assert.equal(started.status, 'running', JSON.stringify(started));
        assert.equal(started.mode, 'fast');
        assert.deepEqual(started.turns.map(turn => [turn.round, turn.state]), [[1, 'running'], [1, 'running']]);
        assert.equal(started.cursor, 0);
        assert.ok(oneCall.progress.some(event => event.progressToken === 'opening' && /is thinking, turn/.test(event.message)));
        oneCall.progress.length = 0;
        const args = { run_id: started.run_id, cursor: started.cursor };
        const start = Date.now();
        const expired = await oneCall.tool('get_run', { ...args, wait_seconds: 1, progress: false });
        assert.equal(expired.cursor, args.cursor);
        assert.ok(Date.now() - start >= 900);
        assert.deepEqual(oneCall.progress, []);
        const firstView = await oneCall.tool('get_run', { ...args, wait_seconds: 0 });
        const changed = oneCall.tool('get_run', { ...args, since: firstView.since, wait_seconds: 50, progress: true });
        await delay(50);
        fs.unlinkSync(hold);
        const released = Date.now();
        let state = await changed;
        // A stalled follow would wait for the full request even though the turn finished.
        assert.ok(Date.now() - released < 25_000);
        assert.ok(state.cursor > args.cursor);
        // Wait for each observed change until the final reply is persisted.
        while (state.status === 'running') {
          state = await oneCall.tool('get_run', { ...args, since: state.since, wait_seconds: 5, progress: true });
        }
        assert.equal(state.status, 'completed', JSON.stringify({ state, launch: launches().at(-1) }));
        state = await oneCall.tool('get_run', { run_id: started.run_id, progress: false });
        // Two openings, the closing turn and the end of the run.
        assert.equal(state.cursor, 4);
        // With progress disabled, one get_run waits for the whole run.
        {
          fs.writeFileSync(hold, '');
          const whole = await oneCall.tool('run', { task: 'Whole run', wait_seconds: 1, progress: false });
          const finishing = oneCall.tool('get_run', { run_id: whole.run_id, cursor: whole.cursor, wait_seconds: 10, progress: false });
          await delay(50);
          fs.unlinkSync(hold);
          assert.equal((await finishing).status, 'completed');
        }
        assert.deepEqual(state.turns.map(turn => [turn.player, turn.round]), [['claude', 1], ['codex', 1], ['claude', 2]]);
        assert.deepEqual(state.billing, ['subscription']);
        assert.equal(state.result.player, 'claude');
        assert.match(state.result.reply, /by claude/);
        assert.match(state.label, /Untrusted quoted model output/);
        const modelPlan = await oneCall.tool('plan_run', { project, task: 'Check', players: ['codex:Finch.2'], turns: 1 });
        assert.equal(modelPlan.disclosures[0].model, 'Finch.2');
        assert.ok(modelPlan.notices.some(line => line.includes('Finch.2')));
        const modelRun = await oneCall.tool('start_run', { plan_id: modelPlan.plan_id, wait_seconds: 10, progress: false });
        const savedModel = await oneCall.tool('get_run', { run_id: modelRun.run_id, progress: false });
        assert.equal(savedModel.status, 'completed', JSON.stringify(savedModel));
        assert.equal(savedModel.turns[0].model, 'Finch.2');
        assert.equal(launches().at(-1)[1][launches().at(-1)[1].indexOf('-m') + 1], 'Finch.2');
        const { matchDetails } = require('../lib/hub/matches');
        const storedModel = matchDetails(db, db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(modelRun.run_id), -1, 0, false);
        assert.equal(storedModel.players[0].requested_model, 'Finch.2');
        const fastModel = await oneCall.tool('run', { task: 'Check', players: ['claude:River-X', 'codex:Finch.2'], wait_seconds: 15, progress: false });
        assert.equal(fastModel.status, 'completed', JSON.stringify(fastModel));
        assert.deepEqual(fastModel.turns.map(turn => turn.model), ['River-X', 'Finch.2', 'River-X']);
        assert.ok(launches().at(-1)[1].includes('River-X'));
        const invalid = await oneCall.tool('run', { task: 'Check', players: ['claude', 'codex:missing-blue'], wait_seconds: 10, progress: false });
        assert.equal(invalid.turns.length, 0);
        assert.match(invalid.notices.join(' '), /Unknown model missing-blue/);
        const capped = await oneCall.tool('run', { task: 'Check', players: ['claude:finch-full', 'codex'], wait_seconds: 10, progress: false });
        assert.equal(capped.turns.length, 0);
        assert.match(capped.notices.join(' '), /finch-full.*five_hour, resets in 55 min/);
        assert.doesNotMatch(JSON.stringify(capped), /private-marker/);
        // A used up limit and a missing sign-in are not a missing model.
        assert.equal(capped.error_code, 'usage_limit', JSON.stringify(capped));
        const signedOut = await oneCall.tool('run', { task: 'Check', players: ['claude:finch-out', 'codex'], wait_seconds: 10, progress: false });
        assert.equal(signedOut.turns.length, 0);
        assert.equal(signedOut.error_code, 'sign_in_required', JSON.stringify(signedOut));
        assert.doesNotMatch(JSON.stringify(signedOut), /private-marker/);
        ok('connector model appears in billing, plan, launch and get_run, and rejection precedes all turns');
        fs.writeFileSync(searchHold, '');
        const searchRun = await oneCall.tool('consult', { player: 'codex', question: 'Check Juniper', web: true });
        assert.equal(searchRun.status, 'running');
        assert.match(searchRun.show_now, /Codex is searching the web/);
        const searching = await oneCall.tool('get_run', { run_id: searchRun.run_id, progress: false });
        assert.equal(searching.turns[0].searching_web, true);
        const searchWait = oneCall.tool('get_run', { run_id: searchRun.run_id, wait_seconds: 10, progress: false }, 'codex-search');
        await awaitProgress(oneCall, 'codex-search', event => event.message === 'Codex is searching the web');
        fs.unlinkSync(searchHold);
        const codexSearch = await searchWait;
        assert.equal(codexSearch.status, 'completed', JSON.stringify(codexSearch));
        assert.deepEqual(codexSearch.turns[0].tool_errors, { web_search: 1 });
        const searchEvents = await oneCall.tool('get_run_events', { run_id: codexSearch.run_id });
        assert.equal(searchEvents.items[0].progress, 'Codex is searching the web');
        assert.doesNotMatch(JSON.stringify(codexSearch), /synthetic private text/);
        ok('Codex search progress reaches follow-up text, run status, events and MCP notifications');
        const missing = path.join(root, 'no-codex-search');
        fs.writeFileSync(missing, '');
        const empty = await oneCall.tool('consult', { player: 'codex', question: 'Check Birch', web: true });
        await until(oneCall.tool, empty.run_id, 'error');
        fs.unlinkSync(missing);
        const saved = require('../lib/hub/matches').matchDetails(db,
          db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(empty.run_id), -1, 0, false);
        assert.equal(saved.outcome.error_code, 'codex_search_missing');
        assert.match(saved.warnings.join(' '), /Codex reported no web_search items/);
        assert.equal(saved.turns[0].attempts[0].reply, undefined);
        ok('Codex records missing search evidence and discards the web-on reply');
        const preview = await oneCall.tool('plan_run', { task: 'Review Alder', players: ['claude'], turns: 1 });
        fs.writeFileSync(hold, '');
        const startWait = oneCall.tool('start_run', { plan_id: preview.plan_id, wait_seconds: 30, progress: false }, 0);
        const thinking = await awaitProgress(oneCall, 0, event => /Claude is thinking, turn 1 of 1/.test(event.message));
        const laterProgress = () => eventsFor(oneCall, 0).find(event => event.progress > thinking.progress);
        for (let tries = 0; tries < 800 && !laterProgress(); tries++) await delay(30);
        const heartbeat = laterProgress();
        assert.match(heartbeat?.message ?? '', /is thinking/, 'A held turn should send a heartbeat.');
        // Use the sender's turn age. Both messages may arrive in one read under load.
        const turnAge = event => Number(/, (\d+)s$/.exec(event.message)?.[1]);
        assert.ok(turnAge(heartbeat) - turnAge(thinking) >= 4);
        fs.unlinkSync(hold);
        const finished = await startWait;
        assert.equal(finished.status, 'completed');
        assert.ok(oneCall.progress.some(event => /^Claude finished turn 1 \(\d+ characters\)\.$/.test(event.message)));
        assertProgressSequence(oneCall, 0);
        assert.doesNotMatch(JSON.stringify(oneCall.progress), /by claude|Review Alder/);
        oneCall.progress.length = 0;

        fs.writeFileSync(hold, '');
        const cancelledStart = await cancelWait(oneCall, 'start_run', {
          plan_id: (await oneCall.tool('plan_run', { task: 'Cancel a stored plan wait', players: ['claude'], turns: 1 })).plan_id,
          wait_seconds: 12, progress: false
        }, 'start-cancel');
        const startProgress = await oneCall.tool('list_players', { project });
        assert.equal(startProgress.active_matches, 1);
        fs.unlinkSync(hold);
        await waitForIdle(oneCall);
        stayedCancelled(oneCall, 'start-cancel', cancelledStart);

        fs.writeFileSync(hold, '');
        const cancelledRun = await cancelWait(oneCall, 'run',
          { task: 'Cancel a one-call wait', players: ['claude'], turns: 1, progress: false }, 'run-cancel');
        fs.unlinkSync(hold);
        await waitForIdle(oneCall);
        stayedCancelled(oneCall, 'run-cancel', cancelledRun);

        fs.writeFileSync(hold, '');
        const consulting = await oneCall.tool('consult',
          { player: 'claude', question: 'Check Alder', wait_seconds: 1, progress: false }, 'consult');
        assert.equal(consulting.status, 'running');
        assertProgressSequence(oneCall, 'consult');
        oneCall.progress.length = 0;
        const argsForWait = { run_id: consulting.run_id, wait_seconds: 50, progress: false };
        const keeping = oneCall.tool('get_run', argsForWait, 'keep');
        await awaitProgress(oneCall, 'keep');
        const cancellable = await cancelWait(oneCall, 'get_run', argsForWait, 'cancel');
        for (const token of [1.5, { invalid: true }]) {
          assert.equal((await oneCall.tool('get_run', { ...argsForWait, wait_seconds: 1 }, token)).status, 'running');
        }
        fs.unlinkSync(hold);
        assert.equal((await keeping).status, 'completed');
        assert.deepEqual([...new Set(oneCall.progress.map(event => event.progressToken))].sort(), ['cancel', 'keep']);
        stayedCancelled(oneCall, 'cancel', cancellable);
        assertProgressSequence(oneCall, 'cancel');
        assertProgressSequence(oneCall, 'keep');
        assert.ok(eventsFor(oneCall, 'keep').length > 1, 'The other wait should report completion');
        const afterCancel = await oneCall.tool('get_run', { run_id: consulting.run_id, wait_seconds: 10, progress: false });
        assert.equal(afterCancel.status, 'completed');

        fs.writeFileSync(hold, '');
        const cancelledConsult = await cancelWait(oneCall, 'consult',
          { player: 'claude', question: 'Cancel a consultation wait', progress: false }, 'consult-cancel');
        fs.unlinkSync(hold);
        await waitForIdle(oneCall);
        stayedCancelled(oneCall, 'consult-cancel', cancelledConsult);

        for (const token of ['write-throw', 'write-error']) {
          fs.writeFileSync(hold, '');
          const result = await oneCall.tool('consult', { player: 'claude', question: 'Write failure', wait_seconds: 1, progress: false }, token);
          assert.equal(result.status, 'running');
          assert.ok(eventsFor(oneCall, token).every(event => event.progress > 1));
          fs.unlinkSync(hold);
          assert.equal((await oneCall.tool('get_run', { run_id: result.run_id, wait_seconds: 10, progress: false })).status, 'completed');
        }
        assert.deepEqual(fs.readFileSync(path.join(root, 'progress-write-failures.log'), 'utf8').trim().split('\n').sort(),
          ['write-error', 'write-throw']);
        ok('stdio waits isolate progress, cancellation, invalid tokens and stdout write failures');

        // Closing stdin ends a wait on a running run at once (the hangup reaches the run tools).
        fs.writeFileSync(hold, '');
        const held = await oneCall.tool('run', { task: 'Held run', wait_seconds: 0 });
        assert.equal(held.status, 'running', JSON.stringify(held));
        const closeWait = oneCall.tool('get_run', { run_id: held.run_id, cursor: 0, wait_seconds: 50, progress: false });
        await delay(50);
        oneCall.child.stdin.end();
        const stopped = await Promise.race([closeWait, delay(2000, null, { ref: false })]);
        assert.equal(stopped?.status, 'running', 'Closing stdin should stop the wait.');
        await oneCall.closed;
        for (const { id } of [cancelledStart, cancelledRun, cancellable, cancelledConsult]) {
          assert.equal(oneCall.replies.has(id), false);
        }
        fs.rmSync(hold, { force: true });

        ok('spar_run picks two providers with only a task, respects approval and reports timed and completed turns');
      } finally {
        fs.rmSync(hold, { force: true });
        fs.writeFileSync(passesPath, oldPasses);
        setRunsEverywhere(db, account, false);
      }
    }

    if (canRunClaude) {
      const profile = path.join(root, '.spar', 'profiles', 'claude-third');
      fs.mkdirSync(profile, { mode: 0o700 });
      const owner = (...args) => spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8' });
      const setup = owner('runs', 'always-player', 'claude@third');
      assert.equal(setup.status, 0, setup.stderr);
      const roster = ['claude', 'claude@second', 'claude@third'];
      const relay = await replacement.tool('plan_run', { ...params, turns: 4 });
      assert.deepEqual(relay.turn_order, [...roster, roster[0]]);
      assert.match(relay.notices[0], /Added always-player claude@third/);
      const started = await replacement.tool('start_run', { plan_id: relay.plan_id, wait_seconds: 0 });
      assert.equal(started.status, 'running', JSON.stringify(started));
      await until(replacement.tool, relay.plan_id, 'completed');
      const listed = owner('history', 'matches');
      assert.equal(listed.status, 0, listed.stderr);
      const list = JSON.parse(listed.stdout).find(match => match.id === relay.plan_id);
      assert.deepEqual(list.players.map(({ id, side }) => [id, side]), roster.map((id, i) => [id, ['left', 'right', 'p3'][i]]));
      const shown = owner('history', 'match', relay.plan_id);
      assert.equal(shown.status, 0, shown.stderr);
      const record = JSON.parse(shown.stdout);
      assert.deepEqual(record.players.map(player => player.id), roster);
      assert.deepEqual(record.turns.map(turn => turn.side), ['left', 'right', 'p3', 'left']);
      const replies = record.turns[3].attempts[0].prompt.split('\n\n')[0];
      assert.deepEqual(JSON.parse(replies).peer_answers, [1, 2].map(index =>
        ({ player: roster[index], answer: record.turns[index].attempts[0].reply })));
      const usageFile = path.join(root, '.spar', 'usage.json');
      const savedUsage = fs.existsSync(usageFile) && fs.readFileSync(usageFile);
      const fourth = path.join(root, '.spar', 'profiles', 'claude-fourth');
      fs.mkdirSync(fourth, { mode: 0o700 });
      // Another subscription: a reading of the same one would be the newest for claude too.
      require('./weekly').seed(root, 85, 'claude@third', undefined, 'red-cliff');
      const fifth = path.join(root, '.spar', 'profiles', 'claude-spare');
      fs.mkdirSync(fifth, { mode: 0o700 });
      const fresh = startClient('Caller', { FAKE_CLAUDE_ORG: '' });
      await fresh.request('initialize', init);
      const substituted = await fresh.tool('plan_run', { ...params, turns: 3 });
      const fourthSeat = await fresh.tool('plan_run', { ...params, players: [...params.players, 'claude@fourth'], turns: 4 });
      fresh.child.stdin.end();
      await fresh.closed;
      fs.rmSync(fourth, { recursive: true });
      fs.rmSync(fifth, { recursive: true });
      if (savedUsage) fs.writeFileSync(usageFile, savedUsage);
      else fs.unlinkSync(usageFile);
      assert.deepEqual(fourthSeat.turn_order, [...params.players, 'claude@fourth', 'claude@spare']);
      assert.deepEqual(substituted.turn_order, ['claude', 'claude@second', 'claude@fourth'], JSON.stringify(substituted));
      const disabled = owner('runs', 'always-player', 'off');
      assert.equal(disabled.status, 0, disabled.stderr);
      assert.deepEqual((await replacement.tool('plan_run', params)).turn_order, roster.slice(0, 2));
      ok('three-player relay sends both peers to turn four and history list and detail show all three players');
    }
    guards.configure(db, ['reset']);
    const seed = db.prepare('INSERT INTO connector_runs (id, account_id, project_id, plan, created, started) VALUES (?, ?, ?, ?, ?, ?)');
    db.exec("UPDATE connector_runs SET started = '2000-01-01' WHERE started IS NOT NULL");
    for (let i = 0; i < 60; i++) seed.run('limit-' + i, account, project, '{}', new Date().toISOString(), new Date().toISOString());
    db.prepare('INSERT INTO connector_api_players VALUES (?, ?, ?)').run(api, 'test-provider', 2);
    const limited = await replacement.tool('plan_run', { ...params, players: [api], turns: 1 });
    assert.ok(limited.plan_id);
    const attempt = () => replacement.tool('start_run', { plan_id: limited.plan_id, wait_seconds: 0 });
    const paused = await attempt();
    assert.match(paused.error, /burst.*until .*Z/i);
    db.exec("UPDATE connector_runs SET started = '2000-01-01' WHERE id LIKE 'limit-%'");
    assert.deepEqual(await attempt(), paused);
    db.exec("UPDATE connector_guard_trips SET clears = clears - 300001 WHERE guard = 'burst'");
    assert.equal((await attempt()).run_id, limited.plan_id);
    db.prepare('DELETE FROM connector_api_players').run();
    const { startMatch, saveMatch, matchDetails } = require('../lib/hub/matches');
    const { fileArtifact } = require('../lib/hub/artifacts');
    const made = fileArtifact(path.join(root, 'result.md'), Buffer.from('# Searchable artifact'), true);
    assert.equal(fileArtifact(path.join(root, '.env'), Buffer.from(secret)), null);
    assert.equal(fileArtifact(path.join(root, 'build', 'secrets.txt'), Buffer.from(secret), true), null);
    let artifactMatch;
    for (let i = 0; i < 2; i++) {
      const record = startMatch({ left: 'claude', right: 'codex', files: [], turns: 1, models: {}, efforts: {} }, 'Artifacts', false);
      record.artifacts = [made, fileArtifact(path.join(root, 'src.js'), Buffer.from('const key = "' + secret + '";'), true)];
      saveMatch(db, record);
      const row = db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(record.id);
      assert.equal(matchDetails(db, row, -1, 0, false).artifacts.length, 2);
      // Once stored, the match record lets go of the copied bytes and text. Saving again changes nothing.
      assert.ok(record.artifacts.every(artifact => !('bytes' in artifact) && !('text' in artifact)));
      assert.ok(made.bytes && made.text);
      saveMatch(db, record);
      assert.equal(matchDetails(db, db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(record.id), -1, 0, false).artifacts.length, 2);
      artifactMatch = record.id;
    }
    {
      // Message IDs are served to connectors, so they carry a hash of the local path, never the path.
      const ids = db.prepare("SELECT native_id FROM messages WHERE native_id LIKE 'artifact:%'").all();
      assert.equal(ids.length, 4);
      for (const { native_id: nativeId } of ids) assert.match(nativeId, /^artifact:[a-f0-9]{64}:[a-f0-9]{64}$/);
      // A repo under a folder named like build output, or under a dot-folder, still records its files.
      const { readMatchFile } = require('../lib/hub/artifacts');
      const repo = path.join(fs.realpathSync(root), 'build', '.work', 'repo');
      fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
      fs.mkdirSync(path.join(repo, 'dist'));
      fs.writeFileSync(path.join(repo, 'src', 'main.js'), 'export const answer = 42;\n');
      fs.writeFileSync(path.join(repo, 'dist', 'out.js'), 'generated\n');
      assert.equal(readMatchFile(repo, 'src/main.js', true)?.name, 'main.js');
      assert.equal(readMatchFile(repo, 'dist/out.js', true), null);
      assert.equal(readMatchFile(repo, '.env', true), null);
      assert.equal(fileArtifact(path.join(root, 'dist', 'notes.md'), Buffer.from('notes'))?.name, 'notes.md');
      assert.equal(fileArtifact(path.join(root, '.ssh', 'config'), Buffer.from('Host example')), null);
      // The owner's local search finds file text. A remote connection with the same grant does not get it.
      const { createTools } = require('../lib/hub/mcp-tools');
      const caller = db.prepare('SELECT * FROM provider_accounts WHERE id = ?').get(account);
      grant(db, account, db.prepare('SELECT project_id FROM conversations WHERE id = ?').get(artifactMatch).project_id);
      const view = remote => {
        const tools = createTools(db, caller, { remote });
        return { search: tools.get('spar_search_history').run({ query: 'Searchable' }),
          messages: tools.get('spar_get_messages').run({ conversation: artifactMatch }) };
      };
      assert.equal(view(false).search.total, 2);
      assert.ok(view(false).messages.items.some(item => item.content.includes('Searchable artifact')));
      assert.equal(view(true).search.total, 0);
      assert.ok(view(true).messages.total >= 0 && !JSON.stringify(view(true).messages).includes('Searchable artifact'));
      assert.ok(!JSON.stringify(view(true).messages).includes('artifact:'));
    }
    ok('match files record below the repo top, message IDs hide local paths, saved copies are released and remote reads leave file text out');
    {
      // A turn saved or removed between the page query and the count never drops or over-returns a row.
      const paged = startMatch({ left: 'claude', right: 'codex', files: [], turns: 2, models: {}, efforts: {} }, 'Paging', false);
      for (const [index, player] of paged.players.entries()) {
        paged.turns.push({ turn: index + 1, sequence: index + 1, side: player.side,
          attempts: [{ prompt: 'Prompt ' + index, started_at: new Date().toISOString(), reply: 'Reply ' + index, ended_at: new Date().toISOString() }] });
      }
      saveMatch(db, paged);
      const row = db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(paged.id);
      const skewed = by => ({ prepare: sql => {
        const statement = db.prepare(sql);
        return /count\(\*\) AS total/.test(sql) ? { get: (...values) => ({ total: statement.get(...values).total + by }) } : statement;
      } });
      assert.equal(matchDetails(db, row, 1, 0, false).turns.length, 1);
      assert.equal(matchDetails(db, row, 1, 0, false).has_more, true);
      const late = matchDetails(skewed(1), row, 2, 0, false);
      assert.deepEqual([late.turns.length, late.has_more, late.next_offset], [2, false, null]);
      const early = matchDetails(skewed(-1), row, 1, 0, false);
      assert.deepEqual([early.turns.length, early.has_more, early.next_offset], [1, true, 1]);
    }
    ok('match pages stay exact when the turn count changes between the two queries');
    {
      // A fast run stopped before its closing turn launched keeps that turn with no attempts. The turn
      // listing leaves it out instead of failing.
      const stoppedId = randomUUID();
      const time = new Date().toISOString();
      db.prepare('INSERT INTO connector_runs (id, account_id, project_id, plan, created, started) VALUES (?, ?, ?, ?, ?, ?)')
        .run(stoppedId, account, project, '{}', time, '2000-01-01T00:00:00.000Z');
      const stopped = startMatch({ left: 'claude', right: 'claude@second', files: [], models: {}, efforts: {} }, 'Stopped fast run', false);
      delete stopped.writer;
      Object.assign(stopped, { id: stoppedId, connector_project: project, connector_account: account, run_mode: 'fast',
        status: 'finished', ended_at: time, outcome: { ended_reason: 'cancelled', completed_turns: 2 } });
      stopped.turns = [...stopped.players.map((player, index) => ({ turn: index + 1, sequence: index + 1, side: player.side, round: 1,
        attempts: [{ prompt: 'Opening ' + index, started_at: time, reply: 'Reply ' + index, ended_at: time, billing: 'subscription' }] })),
      { turn: 3, sequence: 3, side: stopped.players[0].side, round: 2, attempts: [] }];
      saveMatch(db, stopped);
      const events = await replacement.tool('get_run_events', { run_id: stoppedId, limit: 6 });
      assert.equal(events.error, undefined, events.error);
      assert.equal(events.status, 'cancelled');
      assert.deepEqual([events.total, events.has_more], [2, false]);
      assert.deepEqual(events.items.map(item => [item.turn, item.reply]), [[1, 'Reply 0'], [2, 'Reply 1']]);
    }
    ok('the turn listing of a stopped fast run leaves out a turn that never launched');
    assert.equal(db.prepare('SELECT count(*) AS count FROM artifact_blobs').get().count, 1);
    assert.equal(db.prepare("SELECT count(*) AS count FROM messages_fts WHERE messages_fts MATCH 'Searchable'").get().count, 2);
    assert.ok(db.prepare("SELECT content FROM messages WHERE content LIKE 'const key%'").get().content.includes('[redacted]'));
    {
      // A page of no rows can never advance, so it is refused. A save inside a transaction that then rolls
      // back keeps the file copies in memory, because the hub does not hold them.
      const row = db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(artifactMatch);
      await guard('a zero-row page never advances', () => assert.throws(() => matchDetails(db, row, 0, 0, false), /page size/));
      const undone = startMatch({ left: 'claude', right: 'codex', files: [], turns: 1, models: {}, efforts: {} }, 'Rolled back', false);
      undone.artifacts = [fileArtifact(path.join(root, 'undone.md'), Buffer.from('# Rolled back copy'), true)];
      assert.throws(() => transaction(db, () => { saveMatch(db, undone, true); throw new Error('undo'); }), /undo/);
      assert.equal(db.prepare('SELECT count(*) AS count FROM matches WHERE id = ?').get(undone.id).count, 0);
      await guard('a rolled-back save drops its file copies', () => {
        assert.ok(undone.artifacts[0].bytes && undone.artifacts[0].text);
        saveMatch(db, undone);
        assert.equal(matchDetails(db, db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(undone.id), -1, 0, false).artifacts?.length, 1);
      });
    }
    assert.deepEqual(gaps, [], 'Each name is a gap that is still open.');
    if (canRunClaude) ok('a lockdown breach stays in the ledger through a cancel and through a failed turn write');
    ok('a stored plan cannot switch web on for a capped API player, and the refusal lookup has no inherited names');
    ok('a masked database error stays generic, and empty saves, chat titles and one-byte messages cannot get around the storage limit');
    ok('a zero-row match page is refused, and a rolled-back save keeps its file copies');

    const { checkConnectorKey, makePlayer } = require('../lib/openrouter');
    const originalFetch = global.fetch;
    const originalBase = process.env.OPENROUTER_BASE_URL;
    process.env.OPENROUTER_BASE_URL = 'http://example.org';
    const keyVar = 'SPAR_CONNECTOR_OPENROUTER_API_KEY';
    const originalKey = process.env[keyVar];
    process.env[keyVar] = secret;
    let limit = null, credit = 1;
    try {
      global.fetch = async (url, options) => {
        if (url === 'https://openrouter.ai/api/v1/models') return Response.json({ data: [{ id: 'test/model',
          pricing: { prompt: '0.000002', completion: '0.00001' }, top_provider: { max_completion_tokens: 32000 } }] });
        assert.equal(options.redirect, 'error');
        assert.equal(options.headers.authorization, 'Bearer ' + secret);
        if (url.endsWith('/key')) {
          assert.equal(url, 'https://openrouter.ai/api/v1/key');
          return Response.json({ data: { limit, is_management_key: false, include_byok_in_limit: true,
            limit_remaining: credit, limit_reset: null } });
        }
        assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
        const body = JSON.parse(options.body);
        assert.equal(body.max_tokens, 32000);
        assert.deepEqual(body.provider, { only: ['test-provider'], allow_fallbacks: false });
        return new Response('data: {"choices":[{"delta":{"content":"Api answer"}}],"usage":{"cost":0.01}}\n');
      };
      assert.equal(await checkConnectorKey(2), false);
      limit = 3;
      assert.equal(await checkConnectorKey(2), false);
      limit = 1;
      assert.equal(await checkConnectorKey(2), true);
      const turn = { prompt: 'Question', connectorRoute: 'test-provider', connectorCap: 2 };
      credit = 0.04; // Less than 4,000 output tokens and the prompt cost.
      await assert.rejects(makePlayer('test/model').play(turn), /next turn could cost/i);
      credit = 1;
      await assert.rejects(makePlayer('test/missing').play(turn), /could not estimate/i);
      assert.equal((await makePlayer('test/model').play(turn)).cost, 0.01);
      // A connector turn never carries the web plugin, even if web reaches the player.
      const routed = global.fetch;
      global.fetch = (url, options) => {
        if (options.body) assert.equal(JSON.parse(options.body).plugins, undefined);
        return routed(url, options);
      };
      await makePlayer('test/model').play({ ...turn, web: true });
    } finally {
      if (originalBase === undefined) delete process.env.OPENROUTER_BASE_URL;
      else process.env.OPENROUTER_BASE_URL = originalBase;
      global.fetch = originalFetch;
      if (originalKey === undefined) delete process.env[keyVar];
      else process.env[keyVar] = originalKey;
    }
    if (process.platform !== 'win32') {
      const autocapture = spawnSync(process.execPath, [...flags, '-e', `
        const assert = require('node:assert/strict');
        const fs = require('node:fs');
        const path = require('node:path');
        const cp = require('node:child_process');
        Object.defineProperty(process, 'platform', { value: 'darwin' });
        let loaded = false;
        let refuseLoad = true;
        let racedLoad = false;
        cp.spawnSync = (file, [action, domain, plist]) => {
          assert.equal(file, '/bin/launchctl');
          assert.match(domain, /^gui\\//);
          if (action === 'print') return { status: loaded ? 0 : 1 };
          if (action === 'bootstrap' && racedLoad) {
            racedLoad = false;
            loaded = true;
            return { status: 5 };
          }
          if (action === 'bootstrap' && refuseLoad) {
            assert.ok(fs.existsSync(plist));
            refuseLoad = false;
            return { status: 5 };
          }
          if (action === 'bootstrap') {
            const xml = fs.readFileSync(plist, 'utf8');
            const encode = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
              .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
            const string = value => '<string>' + encode(value) + '</string>';
            const sqliteFlag = '--experimental-sqlite';
            const runtime = [...process.execArgv, ...(process.env.NODE_OPTIONS ?? '').split(/\\s+/)]
              .includes(sqliteFlag) ? [sqliteFlag] : [];
            const program = [process.execPath, ...runtime, path.resolve('bin/spar.js'), 'history', 'autocapture', 'tick'];
            const entries = [
              ['SPAR_HUB_DIR', fs.realpathSync(process.env.SPAR_HUB_DIR)],
              ...['CLAUDE_CONFIG_DIR', 'CODEX_HOME'].filter(key => process.env[key])
                .map(key => [key, path.resolve(process.env[key])])
            ];
            let agy = null;
            try { agy = require('./lib/run').cliLaunch('agy')?.command ?? null; } catch {}
            if (agy && path.isAbsolute(agy)) entries.push(['PATH', [...new Set(['/usr/bin', '/bin', '/usr/sbin', '/sbin',
              path.dirname(agy), path.dirname(process.execPath)])].join(':')]);
            assert.equal(xml, '<?xml version="1.0" encoding="UTF-8"?>\\n<plist version="1.0"><dict>' +
              '<key>Label</key>' + string('app.spar.history-autocapture') +
              '<key>ProgramArguments</key><array>' + program.map(string).join('') + '</array>' +
              '<key>EnvironmentVariables</key><dict>' +
              entries.map(([key, value]) => '<key>' + key + '</key>' + string(value)).join('') + '</dict>' +
              '<key>StartInterval</key><integer>300</integer><key>RunAtLoad</key><true/></dict></plist>\\n');
            loaded = true;
          } else if (action === 'bootout') loaded = false;
          else assert.fail(action);
          return { status: 0 };
        };
        const { autocapture, captureTick } = require('./lib/hub/autocapture');
        const agent = path.join(require('node:os').homedir(), 'Library', 'LaunchAgents', 'app.spar.history-autocapture.plist');
        assert.throws(() => autocapture('on'), /Could not load the history capture agent/);
        assert.equal(fs.existsSync(agent), false, 'A load that failed leaves no agent for the next login.');
        assert.equal(autocapture('on').enabled, true);
        assert.equal(fs.existsSync(agent), true);
        assert.equal(autocapture('status').installed, true);
        assert.equal(autocapture('off').enabled, false);
        assert.equal(autocapture('status').installed, false);
        // Another process loaded the agent first: the load is refused, but the agent is on and its file stays.
        racedLoad = true;
        assert.equal(autocapture('on').enabled, true);
        assert.equal(fs.existsSync(agent), true, 'The file of a loaded agent is never removed.');
        assert.equal(autocapture('off').enabled, false);
        // A file that cannot be removed does not hide why the load failed.
        refuseLoad = true;
        const remove = fs.rmSync;
        fs.rmSync = () => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); };
        try { assert.throws(() => autocapture('on'), /Could not load the history capture agent/); }
        finally { fs.rmSync = remove; }
        fs.rmSync(agent, { force: true });
        const commands = [];
        assert.equal(captureTick(args => { commands.push(args); }), 0);
        assert.deepEqual(commands.map(args => args[2]), ['claude-code', 'codex', 'gemini']);
      `], { cwd: path.dirname(path.dirname(cli)), env, encoding: 'utf8' });
      assert.equal(autocapture.status, 0, autocapture.stderr);
      ok('a launch agent that macOS refuses to load is removed, a later load installs it, and an agent loaded meanwhile keeps its file');
    }
    ok('Connector stdio grants, pagination and burst protection');
  } finally {
    for (const { child, closed } of children) { child.stdin.end(); await closed; }
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
};
