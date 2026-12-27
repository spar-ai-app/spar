'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-p34-'));
process.env.HOME = home;
process.env.USERPROFILE = home;

const { codexTelemetry } = require('../../lib/codex-telemetry.js');

const yesterday = Date.UTC(2026, 5, 18, 12);
const today = Date.UTC(2026, 5, 19, 12);
const stampYesterday = new Date(yesterday).toISOString();
const stampToday = new Date(today).toISOString();
const meta = (id, stamp) => JSON.stringify({ type: 'session_meta', timestamp: stamp, payload: { id } });
const turn = (model, stamp) => JSON.stringify({ type: 'turn_context', timestamp: stamp, payload: { model } });
const tokenCount = (stamp) => JSON.stringify({ type: 'event_msg', timestamp: stamp, payload: { type: 'token_count', info: { total: 42 }, rate_limits: null } });

async function run() {
  // First verified file has only yesterday's events; second has this turn.
  {
    const config = fs.mkdtempSync(path.join(home, 'cfg-'));
    const dir = path.join(config, 'sessions', '2026', '06', '19');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'rollout-a-thread-1.jsonl'), [meta('thread-1', stampYesterday), turn('yesterday-model', stampYesterday), tokenCount(stampYesterday)].join('\n') + '\n');
    fs.writeFileSync(path.join(dir, 'rollout-b-thread-1.jsonl'), [meta('thread-1', stampYesterday), turn('today-model', stampToday), tokenCount(stampToday)].join('\n') + '\n');
    const p = {};
    await codexTelemetry(config, 'thread-1', today, today, today, p);
    assert.equal(p.model, 'today-model');
    assert.equal(p.rollout_token_count.length, 1);
    assert.equal(p.rollout_token_count[0].info.total, 42);
  }
  // No candidate has telemetry in the span: no model, no token counts.
  {
    const config = fs.mkdtempSync(path.join(home, 'cfg-'));
    const dir = path.join(config, 'sessions', '2026', '06', '19');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'rollout-a-thread-1.jsonl'), [meta('thread-1', stampYesterday), turn('yesterday-model', stampYesterday)].join('\n') + '\n');
    const p = {};
    await codexTelemetry(config, 'thread-1', today, today, today, p);
    assert.equal(p.model, undefined);
    assert.equal(p.rollout_token_count, undefined);
  }
}

run().catch(err => { throw err; });
