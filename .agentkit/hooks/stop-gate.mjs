// Claude Code Stop hook: when Claude tries to finish after editing code, run the checks.
// Failing checks send Claude back to fix them (up to maxBlocks times), then it may stop with a warning.
// Once checks pass, it reminds Claude once per session to update the local git-ignored PROGRESS.md.
import path from 'node:path';
import { STATE, IN_REVIEW, loadConfig, readStdinJson, readJson, writeJson, isCodeFile, treeFingerprint, runChecks, formatFailures, log } from './lib.mjs';

if (IN_REVIEW) process.exit(0);
const cfg = loadConfig();
if (!cfg.stopGate.enabled || cfg.checks.length === 0) process.exit(0);

const input = await readStdinJson();
const sessionFile = path.join(STATE, 'sessions', `${input.session_id || 'unknown'}.json`);
const s = readJson(sessionFile, { edits: [], blocks: 0, progressNudged: false });
const codeEdits = s.edits.filter(f => isCodeFile(f, cfg));
if (codeEdits.length === 0) process.exit(0); // Nothing changed this session: don't spend time on checks.

const out = obj => { process.stdout.write(JSON.stringify(obj)); process.exit(0); };
const globalFile = path.join(STATE, 'checks.json');
const g = readJson(globalFile, {});
const fp = treeFingerprint(cfg);

if (!fp || fp !== g.lastPassFingerprint) {
  const { ok, results } = runChecks(cfg);
  log('checks', `stop-gate ${ok ? 'PASS' : 'FAIL'} ${results.map(r => `${r.name}:${r.ok ? 'ok' : 'fail'}(${r.seconds}s)`).join(' ')}`);
  if (!ok) {
    if (s.blocks >= cfg.stopGate.maxBlocks) {
      s.blocks = 0; writeJson(sessionFile, s);
      out({ systemMessage: `⚠️ Checks are still failing after ${cfg.stopGate.maxBlocks} attempts. Claude stopped; the latest failure is in .agentkit/state/last-failure.md. Ask Claude to look at it, or run the checks yourself.` });
    }
    s.blocks += 1; writeJson(sessionFile, s);
    out({
      decision: 'block',
      reason: `Automatic checks failed (attempt ${s.blocks} of ${cfg.stopGate.maxBlocks}). Fix the cause; don't weaken or skip tests. ` +
        `If a failure was already there before your change and is unrelated, say so explicitly to the user and add it to your local PROGRESS.md under Known issues.\n\n${formatFailures(results)}`,
    });
  }
  writeJson(globalFile, { ...g, lastPassFingerprint: fp, lastPassAt: new Date().toISOString() });
}
s.blocks = 0;

if (cfg.stopGate.progressReminder && !s.progressNudged && !s.edits.includes('PROGRESS.md')) {
  s.progressNudged = true; writeJson(sessionFile, s);
  out({
    decision: 'block',
    reason: 'Checks pass. Before finishing: briefly update your local, git-ignored PROGRESS.md (Now / Next / Known issues), and add a file in changes/lessons/ if you were corrected or hit a wrong assumption this session. Keep it short. Then finish.',
  });
}
writeJson(sessionFile, s);
process.exit(0);
