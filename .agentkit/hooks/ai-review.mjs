// Background cross-model review. Usage: node ai-review.mjs <fromSha> <toSha>
// Picks the AI that did NOT write the code (Claude Code or Codex, on your own subscriptions), asks it to review
// the diff read-only, and saves the result in docs/reviews/. Started by post-commit; can also be run by hand.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT, STATE, KIT, loadConfig, git, isCodeFile, readJson, writeJson, toolEnv, which, log } from './lib.mjs';

const cfg = loadConfig();
const [fromArg, toArg] = process.argv.slice(2);
if (!fromArg || !toArg) { console.error('usage: node ai-review.mjs <fromSha> <toSha>'); process.exit(2); }
const resolve = r => git(['rev-parse', r]).out || r;
const from = resolve(fromArg), to = resolve(toArg);
const stateFile = path.join(STATE, 'review.json');
const short = s => s.slice(0, 7);

function finish(update) {
  const s = readJson(stateFile, {});
  Object.assign(s, update, { runningPid: null });
  writeJson(stateFile, s);
}

try {
  // 1. Who reviews: whoever didn't write most of these commits.
  const logText = git(['log', '--format=%h %s%n%b%n--', `${from}..${to}`]).out;
  const claudeCommits = (logText.match(/Co-Authored-By:[^\n]*Claude|Claude-Session:/gi) || []).length;
  const commitCount = git(['rev-list', '--count', `${from}..${to}`]).out || '1';
  let reviewer = cfg.review.reviewer;
  if (reviewer === 'auto') reviewer = claudeCommits * 2 >= Number(commitCount) ? 'codex' : 'claude';
  const bin = { claude: 'claude', codex: 'codex' };
  if (!which(bin[reviewer])) {
    const other = reviewer === 'claude' ? 'codex' : 'claude';
    if (!which(bin[other])) throw new Error('neither the claude nor the codex command was found');
    reviewer = other;
  }

  // 2. The diff (code only), capped.
  const files = git(['diff', '--name-only', from, to]).out.split('\n').filter(f => f && isCodeFile(f, cfg));
  if (files.length === 0) { finish({ pendingFrom: to, pendingLines: 0, lastError: null }); process.exit(0); }
  let diff = git(['diff', '--no-color', '-U5', from, to, '--', ...files]).out;
  let note = '';
  if (diff.length > cfg.review.maxDiffChars) {
    diff = diff.slice(0, cfg.review.maxDiffChars);
    note = `\n(The diff was cut off at ${cfg.review.maxDiffChars} characters. Full list of changed files: ${files.join(', ')}. Read files directly for anything cut off.)`;
  }

  // 3. The prompt: the project's own review checklist + rules + the diff.
  const read = f => { try { return fs.readFileSync(path.join(ROOT, f), 'utf8'); } catch { return ''; } };
  const checklist = read('.claude/skills/review-changes/SKILL.md').replace(/^---[\s\S]*?---\s*/, '');
  const rules = read('AGENTS.md').slice(0, 8000);
  const prompt = `You are the reviewer in an automatic cross-model code review. A different AI wrote these changes; your job is to find what it got wrong.
REPORT ONLY. Do not modify, create or delete any files, and do not run commands that change anything. You may read files in this repo for context.
Be specific and skeptical. Don't pad the report: if the changes are fine, say so briefly.

# Review checklist
${checklist}

# Project rules (AGENTS.md)
${rules}

# Commits under review (${short(from)}..${short(to)})
${logText}

# Diff
\`\`\`diff
${diff}
\`\`\`${note}

Output format (markdown):
- A one-paragraph summary of what the changes do.
- Findings, most serious first. Each: **SEVERITY** (BLOCKING / HIGH / MEDIUM / LOW), \`file:line\`, what's wrong, and the fix.
- Final line exactly: VERDICT: PASS, VERDICT: CONCERNS, or VERDICT: BLOCKING`;

  // 4. Run the reviewer on the user's subscription (strip API keys so it doesn't bill an API account).
  const env = toolEnv({ AGENTKIT_IN_REVIEW: '1' });
  for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY']) delete env[k];
  const timeout = cfg.review.timeoutSeconds * 1000;
  let output;
  if (reviewer === 'claude') {
    const args = ['-p', '--output-format', 'text', '--allowedTools', 'Read,Grep,Glob', '--disallowedTools', 'Edit,Write,MultiEdit,NotebookEdit,Bash'];
    if (cfg.review.claudeModel) args.push('--model', cfg.review.claudeModel);
    const r = spawnSync('claude', args, { cwd: ROOT, env, input: prompt, encoding: 'utf8', timeout, maxBuffer: 32 * 1024 * 1024, shell: process.platform === 'win32' });
    if (r.status !== 0 || !r.stdout.trim()) throw new Error(`claude exited ${r.status ?? r.error?.code}: ${(r.stderr || r.stdout || '').trim().slice(-400)}`);
    output = r.stdout.trim();
  } else {
    const outFile = path.join(os.tmpdir(), `agentkit-review-${process.pid}.md`);
    const args = ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '--output-last-message', outFile];
    if (cfg.review.codexModel) args.push('-m', cfg.review.codexModel);
    args.push('-');
    const r = spawnSync('codex', args, { cwd: ROOT, env, input: prompt, encoding: 'utf8', timeout, maxBuffer: 32 * 1024 * 1024, shell: process.platform === 'win32' });
    try { output = fs.readFileSync(outFile, 'utf8').trim(); fs.unlinkSync(outFile); } catch {}
    if (!output) throw new Error(`codex exited ${r.status ?? r.error?.code}: ${(r.stderr || '').trim().slice(-400)}`);
  }

  // 5. Save it.
  const verdict = ((output.match(/VERDICT:\s*(PASS|CONCERNS|BLOCKING)/i) || [])[1] || 'UNKNOWN').toUpperCase();
  const stamp = new Date().toISOString().slice(0, 16).replace('T', '-').replace(':', '');
  const name = `${stamp}-${short(to)}.md`;
  const reviewerName = reviewer === 'claude' ? 'Claude (Claude Code)' : 'ChatGPT (Codex)';
  const doc = `# Review of ${short(from)}..${short(to)}

Reviewer: ${reviewerName}
Verdict: ${verdict}
Status: ${verdict === 'PASS' ? 'resolved' : 'open'}
Files: ${files.length}

${output}
`;
  fs.mkdirSync(path.join(ROOT, 'docs/reviews'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'docs/reviews', name), doc);

  // Anything committed while the review ran stays pending for the next one.
  let after = 0;
  for (const row of git(['diff', '--numstat', to, 'HEAD']).out.split('\n')) {
    const [a, d, f] = row.split('\t');
    if (f && isCodeFile(f, cfg) && a !== '-') after += Number(a) + Number(d);
  }
  finish({ pendingFrom: to, pendingLines: after, lastError: null, lastResult: { file: `docs/reviews/${name}`, verdict, reviewer, at: new Date().toISOString() } });
  log('review', `done ${short(from)}..${short(to)} by ${reviewer}: ${verdict} -> docs/reviews/${name}`);

  if (process.platform === 'darwin' && verdict !== 'PASS') {
    spawnSync('osascript', ['-e', `display notification "${verdict}: see docs/reviews/${name}" with title "Code review by ${reviewerName}"`]);
  }
} catch (e) {
  log('review', `FAILED ${short(from)}..${short(to)}: ${e.message}`);
  finish({ lastError: `${new Date().toISOString().slice(0, 16)} ${String(e.message).slice(0, 200)}` });
  process.exit(1);
}
