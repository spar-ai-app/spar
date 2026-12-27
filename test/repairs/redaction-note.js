'use strict';
if (!require('../../lib/hub/store').sqlite()) { console.log('skipped: this Node has no node:sqlite'); process.exit(0); }
const assert = require('node:assert/strict');
const { state, open } = require('../fakes/hub-connector');
const { redactions, redactionLine, matchEntries } = require('../../lib/redaction-note');

async function main() {
  const sample = redactions([{
    turn: 2,
    player: 'claude',
    text: 'a\nb\nc\nx [redacted]\n\n\n\n\n[redacted]\n\n\n[redacted]',
  }]);
  assert.deepEqual(sample, [{ turn: 2, player: 'claude', count: 3, lines: [4, 9, 12] }]);
  assert.equal(
    redactionLine(sample[0]),
    'Turn 2, claude: [redacted] appears 3 times, on lines 4, 9 and 12. spar uses this marker for possible secrets, including false positives in ordinary code. The player may also have written it.'
  );

  const many = redactions([{ text: Array(12).fill('line [redacted]').join('\n') }]);
  assert.deepEqual(many, [{ count: 12, lines: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], more_lines: true }]);
  assert.equal(
    redactionLine(many[0]),
    '[redacted] appears 12 times, on lines 1, 2, 3, 4, 5, 6, 7, 8, 9, 10 and more. spar uses this marker for possible secrets, including false positives in ordinary code. The player may also have written it.'
  );

  assert.deepEqual(redactions([{ turn: 1, player: 'claude', text: 'plain' }]), []);
  assert.deepEqual(redactions(matchEntries([{ turn: 1, agent: 'Fern', text: 'x [redacted]' }, { turn: 2, agent: 'Pond', text: 'ANSWER:\n\nfine\n[redacted]\n\nNOTES:\nnone' }], '\nfine\n[redacted]\n')), [{ turn: 1, player: 'Fern', count: 1, lines: [1] }, { turn: 2, player: 'Pond', count: 1, lines: [2] }]);
  assert.deepEqual(matchEntries(undefined, undefined), []);

  const { db, project, surfaces } = open();
  try {
    state.play = async id => ({ text: id === 'claude' ? 'plain' : 'one\nconst x = [redacted]' });
    const expected = [{ turn: 2, player: 'codex', count: 1, lines: [2] }];
    const linePattern = /^Turn 2, codex: \[redacted\] appears once, on line 2\./;

    for (const [name, call] of surfaces) {
      const run = await call('run', {
        project,
        task: 'Name a boat',
        players: ['claude', 'codex'],
        turns: 2,
        wait_seconds: 0,
        progress: false,
      });
      let status;
      do {
        status = await call('get_run', { run_id: run.run_id, wait_seconds: 5 });
      } while (status.status === 'running');

      assert.deepEqual(status.redactions, expected, `${name}: status.redactions`);
      assert.ok(status.notices.some(line => linePattern.test(line)), `${name}: status.notices`);

      const result = await call('get_run_result', { run_id: run.run_id });
      assert.deepEqual(result.redactions, expected, `${name}: result.redactions`);
      assert.ok(result.notices.some(line => linePattern.test(line)), `${name}: result.notices`);

      const turnOne = await call('get_run_result', { run_id: run.run_id, turn: 1 });
      assert.equal(turnOne.redactions, undefined, `${name}: turn 1 redactions`);
    }
  } finally {
    db.close();
  }
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
