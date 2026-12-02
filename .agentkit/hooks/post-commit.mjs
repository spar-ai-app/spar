// Git post-commit hook: counts changed code lines and, when enough have built up (and the cooldown has
// passed), starts a background review by the other AI. Never blocks or slows the commit.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, STATE, KIT, IN_REVIEW, loadConfig, git, isCodeFile, readJson, writeJson, log } from './lib.mjs';

if (IN_REVIEW || process.env.AGENTKIT_NO_REVIEW === '1') process.exit(0);
const cfg = loadConfig();
if (!cfg.review.enabled) process.exit(0);
// Skip during rebases and merges; review the result afterwards.
const gitDir = git(['rev-parse', '--git-dir']).out;
if (['rebase-merge', 'rebase-apply', 'MERGE_HEAD'].some(f => fs.existsSync(path.resolve(ROOT, gitDir, f)))) process.exit(0);

const stateFile = path.join(STATE, 'review.json');
const s = readJson(stateFile, {});
const head = git(['rev-parse', 'HEAD']).out;
const parent = git(['rev-parse', 'HEAD~1']);
if (!s.pendingFrom) s.pendingFrom = parent.ok ? parent.out : '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

let lines = 0;
for (const row of git(['show', '--numstat', '--format=', 'HEAD']).out.split('\n')) {
  const [add, del, file] = row.split('\t');
  if (file && isCodeFile(file, cfg) && add !== '-') lines += Number(add) + Number(del);
}
s.pendingLines = (s.pendingLines || 0) + lines;
s.pendingTo = head;

const lockAlive = () => {
  const pid = s.runningPid;
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const cooledDown = !s.lastRunAt || Date.now() - s.lastRunAt >= cfg.review.cooldownMinutes * 60000;

if (s.pendingLines >= cfg.review.minChangedLines && cooledDown && !lockAlive()) {
  const child = spawn(process.execPath, [path.join(KIT, 'hooks', 'ai-review.mjs'), s.pendingFrom, head], {
    cwd: ROOT, detached: true, stdio: 'ignore', windowsHide: true,
  });
  child.unref();
  s.runningPid = child.pid;
  s.lastRunAt = Date.now();
  log('review', `started review ${s.pendingFrom.slice(0, 7)}..${head.slice(0, 7)} (${s.pendingLines} lines) pid ${child.pid}`);
  console.error(`Started a background code review of the last ${s.pendingLines} changed lines (results in docs/reviews/).`);
}
writeJson(stateFile, s);
