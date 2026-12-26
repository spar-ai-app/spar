'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AGENTS } = require('../../lib/agents.js');

async function main() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lq-')));
  const make = async (name, target) => {
    const repo = path.join(base, name);
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(repo, 'HEAD'), 'ref: refs/heads/main\n');
    const other = path.join(repo, 'other');
    fs.mkdirSync(other, { recursive: true });
    const sub = path.join(repo, 'sub');
    if (target === 'real') fs.mkdirSync(sub, { recursive: true });
    else {
      fs.mkdirSync(target, { recursive: true });
      fs.symlinkSync(target, sub, 'junction');
    }
    await assert.rejects(
      AGENTS.codex.play({ code: true, cwd: sub, root: repo, gitDeny: [], prompt: 'edit', launch: { command: '/usr/bin/false', prefix: [] } }),
      err => target === 'real' ? !/working folder/.test(err.message) : /not a link/.test(err.message),
      `${name}: unexpected rejection`
    );
  };
  await make('outside', path.join(base, 'elsewhere'));
  await make('inside-link', path.join(base, 'inside-link', 'other'));
  await make('real', 'real');
  {
    const repo = path.join(base, 'nested');
    const deeper = path.join(base, 'away', 'deeper');
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(repo, 'HEAD'), 'ref: refs/heads/main\n');
    fs.mkdirSync(deeper, { recursive: true });
    fs.symlinkSync(path.join(base, 'away'), path.join(repo, 'sub'), 'junction');
    await assert.rejects(
      AGENTS.codex.play({ code: true, cwd: path.join(repo, 'sub', 'deeper'), root: repo, gitDeny: [], prompt: 'edit', launch: { command: '/usr/bin/false', prefix: [] } }),
      err => /stays inside the repository/.test(err.message),
      'nested: unexpected rejection'
    );
  }
}
main();
