'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { codexTelemetry } = require('../../lib/codex-telemetry.js');

const now18 = Date.UTC(2026, 5, 18, 12);
const stamp18 = new Date(now18).toISOString();
const now19 = Date.UTC(2026, 5, 19, 12);
const stamp19 = new Date(now19).toISOString();
const meta = (id, stamp) => JSON.stringify({ type: 'session_meta', timestamp: stamp, payload: { id } });
const turn = (model, stamp) => JSON.stringify({ type: 'turn_context', timestamp: stamp, payload: { model } });

function put(config, day, name, lines, stamp) {
  const dir = path.join(config, 'sessions', '2026', '06', String(day).padStart(2, '0'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), lines.join('\n') + '\n');
}

async function run() {
  // Wrong candidate on day 16, valid candidate on day 18.
  {
    const config = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
    put(config, 16, 'rollout-a-fern-x.jsonl', [meta('other', stamp18), turn('wrong', stamp18)], stamp18);
    put(config, 18, 'rollout-a-fern-x.jsonl', [meta('fern-x', stamp18), turn('fern-model', stamp18)], stamp18);
    const p = {};
    await codexTelemetry(config, 'fern-x', Date.UTC(2026, 5, 16, 12), now18, now18, p);
    assert.equal(p.model, 'fern-model');
  }
  // Valid file only on an intermediate day (17), first launch 15 June, now 19 June.
  {
    const config = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
    put(config, 17, 'rollout-a-fern-x.jsonl', [meta('fern-x', stamp19), turn('fern-model', stamp19)], stamp19);
    const p = {};
    await codexTelemetry(config, 'fern-x', Date.UTC(2026, 5, 15, 12), now19, now19, p);
    assert.equal(p.model, 'fern-model');
  }
  // Two files on one day: wrong one named first.
  {
    const config = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
    put(config, 18, 'rollout-a-fern-x.jsonl', [meta('other', stamp18), turn('wrong', stamp18)], stamp18);
    put(config, 18, 'rollout-b-fern-x.jsonl', [meta('fern-x', stamp18), turn('fern-model', stamp18)], stamp18);
    const p = {};
    await codexTelemetry(config, 'fern-x', now18, now18, now18, p);
    assert.equal(p.model, 'fern-model');
  }
  // Only a non-matching session_meta: no model.
  {
    const config = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
    put(config, 18, 'rollout-a-fern-x.jsonl', [meta('other', stamp18), turn('wrong', stamp18)], stamp18);
    const p = {};
    await codexTelemetry(config, 'fern-x', now18, now18, now18, p);
    assert.equal(p.model, undefined);
  }
  // First session_meta is for another id, followed by one for fern-x: no model.
  {
    const config = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
    put(config, 18, 'rollout-a-fern-x.jsonl', [meta('parent', stamp18), meta('fern-x', stamp18), turn('fern-model', stamp18)], stamp18);
    const p = {};
    await codexTelemetry(config, 'fern-x', now18, now18, now18, p);
    assert.equal(p.model, undefined);
  }
  // Only a valid file on day 18.
  {
    const config = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
    put(config, 18, 'rollout-a-fern-x.jsonl', [meta('fern-x', stamp18), turn('fern-model', stamp18)], stamp18);
    const p = {};
    await codexTelemetry(config, 'fern-x', now18, now18, now18, p);
    assert.equal(p.model, 'fern-model');
  }
}

run().catch(err => { throw err; });
