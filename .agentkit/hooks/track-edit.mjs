// Claude Code PostToolUse hook: remembers which files this session edited. Silent, no tokens used.
import path from 'node:path';
import { ROOT, STATE, IN_REVIEW, readStdinJson, readJson, writeJson } from './lib.mjs';

if (IN_REVIEW) process.exit(0);
const input = await readStdinJson();
const p = input?.tool_input?.file_path || input?.tool_input?.notebook_path;
if (!p) process.exit(0);
const rel = path.relative(ROOT, path.resolve(input.cwd || ROOT, p)).replace(/\\/g, '/');
if (rel.startsWith('..')) process.exit(0);
const file = path.join(STATE, 'sessions', `${input.session_id || 'unknown'}.json`);
const s = readJson(file, { edits: [], blocks: 0, progressNudged: false });
if (!s.edits.includes(rel)) s.edits.push(rel);
s.updatedAt = Date.now();
writeJson(file, s);
