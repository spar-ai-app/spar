'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

function days(...times) {
  const result = new Set();
  const all = [...times];
  for (let at = Math.min(...times) + 86400000; at < Math.max(...times) && all.length < 40; at += 86400000) all.push(at);
  for (const time of all) {
    const date = new Date(time);
    result.add(date.toISOString().slice(0, 10).replaceAll('-', path.sep));
    result.add([date.getFullYear(), date.getMonth() + 1, date.getDate()]
      .map(value => String(value).padStart(2, '0')).join(path.sep));
  }
  return result;
}

// Codex exec can emit only aggregate usage on stdout. Its own rollout can also
// report the model and rate-limit observations. Match the native ID before reading
// telemetry and retain events only from this invocation.
async function codexTelemetry(config, thread, firstLaunch, started, ended, provenance) {
  if (typeof thread !== 'string' || !/^[a-z0-9-]+$/i.test(thread)) return;
  try {
    const root = path.join(fs.realpathSync(config), 'sessions');
    if (!fs.lstatSync(root).isDirectory()) return;
    for (const day of days(firstLaunch, started, ended)) {
      const dir = path.join(root, day);
      if (!fs.existsSync(dir) || fs.realpathSync(dir) !== dir) continue;
      const entries = fs.readdirSync(dir, { withFileTypes: true }).filter(file =>
        file.isFile() && file.name.startsWith('rollout-') && file.name.endsWith(`-${thread}.jsonl`));
      for (const entry of entries) {
      const file = path.join(dir, entry.name);
      const handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | fs.constants.O_NONBLOCK);
      try {
        if (!(await handle.stat()).isFile()) continue;
        const input = handle.createReadStream({ autoClose: false });
        let verified = false;
        let hasTelemetry = false;
        const tokenCounts = [];
        for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
          let event;
          try { event = JSON.parse(line); } catch { continue; }
          if (!verified) {
            if (event?.type !== 'session_meta' || event.payload?.id !== thread) break;
            verified = true;
          }
          const time = Date.parse(event?.timestamp);
          if (!(time >= started && time <= ended)) continue;
          const payload = event.payload;
          if (event.type === 'turn_context' && typeof payload?.model === 'string') { provenance.model ||= payload.model; hasTelemetry = true; }
          if (event.type === 'event_msg' && payload?.type === 'token_count') {
            hasTelemetry = true;
            tokenCounts.push({ timestamp: event.timestamp, info: payload.info, rate_limits: payload.rate_limits });
          }
        }
        input.destroy();
        if (!verified) continue;
        if (tokenCounts.length) provenance.rollout_token_count = tokenCounts;
        if (hasTelemetry) return;
      } finally { await handle.close(); }
      }
    }
  } catch { /* The CLI may keep no readable local rollout. */ }
}

module.exports = { codexTelemetry };
