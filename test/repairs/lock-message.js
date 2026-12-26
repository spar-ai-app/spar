'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { lockSync, unlock } = require('../../lib/anthropic-budget');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-message-'));
try {
  {
    const paths = { dir, lock: path.join(dir, 'claude.lock'), windows: true, label: 'Claude API' };
    const folder = lockSync(paths, 1000);
    try {
      assert.throws(() => lockSync(paths, 0), { message: /^Claude API budget is locked\. Try again shortly\.$/ });
    } finally {
      unlock(folder);
    }
  }
  {
    const paths = { dir, lock: path.join(dir, 'gemini.lock'), windows: true, label: 'Gemini API' };
    const folder = lockSync(paths, 1000);
    try {
      assert.throws(() => lockSync(paths, 0), { message: /^Gemini API budget is locked\. Try again shortly\.$/ });
    } finally {
      unlock(folder);
    }
  }
  {
    const paths = { dir, lock: path.join(dir, 'registry.lock'), windows: true };
    const folder = lockSync(paths, 1000);
    try {
      assert.throws(() => lockSync(paths, 0), { message: /^registry\.lock is locked\. Try again shortly\.$/ });
    } finally {
      unlock(folder);
    }
  }
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
