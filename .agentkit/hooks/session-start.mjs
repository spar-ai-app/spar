// Claude Code SessionStart hook: prints a compact project status into Claude's context.
// Kept small on purpose (it's added to every session).
import fs from 'node:fs';
import logs from '../../scripts/log-entries.js';
import path from 'node:path';
import { ROOT, STATE, IN_REVIEW, readJson } from './lib.mjs';

if (IN_REVIEW) process.exit(0);
const read = f => { try { return fs.readFileSync(path.join(ROOT, f), 'utf8'); } catch { return ''; } };
const clip = (t, n) => (t.length > n ? t.slice(0, n).trimEnd() + '\n…(truncated; read the file for more)' : t);

const parts = [];
const progress = read('PROGRESS.md');
if (progress) {
  // Keep the actionable sections only.
  const keep = [];
  let on = false;
  for (const line of progress.split('\n')) {
    if (/^##\s/.test(line)) on = /now|next|known|blocked|issue/i.test(line);
    if (on) keep.push(line);
  }
  parts.push(`## From PROGRESS.md\n${clip((keep.join('\n') || progress).trim(), 1800)}`);
}
const lessons = logs.combined(ROOT, 'lessons').split('\n').filter(l => /^\s*[-*\d]/.test(l));
if (lessons.length) parts.push(`## Lessons (don't repeat these)\n${lessons.slice(0, 20).join('\n')}`);

const reviewsDir = path.join(ROOT, 'docs/reviews');
let open = [];
try {
  for (const f of fs.readdirSync(reviewsDir).filter(f => /^\d{4}-.*\.md$/.test(f)).sort().reverse()) {
    const t = fs.readFileSync(path.join(reviewsDir, f), 'utf8');
    if (!/^Status:\s*open/im.test(t) && !/^- Status:\s*open/im.test(t)) continue;
    const verdict = (t.match(/VERDICT:\s*(PASS|CONCERNS|BLOCKING)/i) || [])[1] || 'UNKNOWN';
    const blocking = (t.match(/\*\*BLOCKING\*\*/g) || []).length;
    const high = (t.match(/\*\*HIGH\*\*/g) || []).length;
    open.push(`- docs/reviews/${f}: verdict ${verdict}, ${blocking} blocking / ${high} high`);
    if (open.length >= 3) break;
  }
} catch {}
if (open.length) parts.push(`## Open automatic reviews\nDeal with BLOCKING and HIGH findings before starting new work, then mark the review "Status: resolved".\n${open.join('\n')}`);

const rs = readJson(path.join(STATE, 'review.json'), {});
if (rs.lastError) parts.push(`Note: the last automatic review failed (${rs.lastError}). It will retry after the next commit.`);

if (parts.length) process.stdout.write(`# Project status (auto-loaded)\n\n${parts.join('\n\n')}\n`);
