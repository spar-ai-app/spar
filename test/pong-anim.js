'use strict';
const assert = require('assert');
const { EventEmitter } = require('events');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const ui = require('../lib/ui');
const {
  CYCLES,
  TICK_MS,
  LIMIT_TICK_MS,
  REDUCED_TICK_MS,
  courtFrame,
  frame,
  detectCaps,
  createRally,
  displayWidth,
  stripAnsi,
  doublesCycleMs,
} = require('../lib/pong-anim');

const BIN = path.join(__dirname, '..', 'bin', 'spar.js');
const visEsc = s => s.replace(/\x1b/g, '\\x1b');

// Deterministic fake clock + timers for createRally tests
function makeClock(start = 100000) {
  let nowMs = start;
  let nextId = 1;
  const intervals = new Map();
  const timeouts = new Map();
  let unrefCount = 0;

  const setInterval = (fn, ms) => {
    const id = nextId++;
    const entry = { fn, ms, next: nowMs + ms, unreffed: false };
    intervals.set(id, entry);
    return {
      id,
      unref() { entry.unreffed = true; unrefCount++; return this; },
    };
  };
  const clearInterval = handle => { if (handle) intervals.delete(handle.id); };

  const setTimeout = (fn, ms) => {
    const id = nextId++;
    const entry = { fn, ms, at: nowMs + ms, unreffed: false };
    timeouts.set(id, entry);
    return {
      id,
      unref() { entry.unreffed = true; unrefCount++; return this; },
    };
  };
  const clearTimeout = handle => { if (handle) timeouts.delete(handle.id); };

  const advance = (deltaMs, { jitter = 0 } = {}) => {
    const target = nowMs + deltaMs;
    while (true) {
      let soonest = target + 1;
      let kind = null;
      let pickId = null;
      for (const [id, entry] of timeouts) {
        const fireAt = entry.at + (typeof jitter === 'function' ? jitter(entry) : jitter);
        if (fireAt <= target && fireAt < soonest) { soonest = fireAt; kind = 'timeout'; pickId = id; }
      }
      for (const [id, entry] of intervals) {
        if (entry.next <= target && entry.next < soonest) { soonest = entry.next; kind = 'interval'; pickId = id; }
      }
      if (!kind) break;
      nowMs = Math.max(nowMs, soonest);
      if (kind === 'timeout') {
        const entry = timeouts.get(pickId);
        timeouts.delete(pickId);
        entry.fn();
      } else {
        const entry = intervals.get(pickId);
        if (entry) {
          entry.next = nowMs + entry.ms;
          entry.fn();
        }
      }
    }
    nowMs = target;
  };

  // Jump clock forward without firing timers (simulates an event-loop stall)
  const jump = deltaMs => { nowMs += deltaMs; };

  return {
    now: () => nowMs,
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
    advance,
    jump,
    activeIntervals: () => [...intervals.values()],
    activeTimeouts: () => [...timeouts.values()],
    unrefCount: () => unrefCount,
  };
}

function makeFakeTTY(columns = 80) {
  const ee = new EventEmitter();
  ee.isTTY = true;
  ee.columns = columns;
  ee.writes = [];
  ee.write = chunk => { ee.writes.push(String(chunk)); return true; };
  return ee;
}

module.exports = async function testPongAnim(ok) {
  // 1. UI exports check: GLYPH and shimmer removed, new API wired
  assert.equal(ui.GLYPH, undefined, 'GLYPH spinner should be removed from lib/ui.js');
  assert.equal(ui.shimmer, undefined, 'shimmer should be removed from lib/ui.js');
  assert.equal(typeof ui.rally, 'function');
  assert.equal(typeof ui.flourish, 'function');
  assert.equal(typeof ui.frame, 'function');
  ok('pong-anim: lib/ui.js replaces shimmer and GLYPH with the pong motion engine');

  // 2. Exact Section 2 braille strip verification (all 7 animations)
  const C256 = { columns: 80, tier: 'braille', color: '256', theme: 'dark' };
  const plainCourt = (s, t) => stripAnsi(courtFrame(s, t, C256));

  // 2.1 Serve
  const serveState = { mode: 'serve', name: 'Claude', color: 'orange', fromLeft: true, step: 'Thinking' };
  const serveStrips = {
    38: '▏ ⠰⠆⠐        ┊           ▐',
    39: '▏ ⠛⠐         ┊           ▐',
    0:  '█⠶⠑          ┊           ▐',
    1:  '▌⠂⠰⠆         ┊           ▐',
    2:  '▌⠂⠐ ⠶        ┊           ▐',
    3:  '▌ ⠐ ⠂⠘⠃      ┊           ▐',
    10: '▌           ⠂┊⣤          ▐',
    20: '▌            ┊        ⠐⠂⠶▐',
  };
  for (const [k, exp] of Object.entries(serveStrips)) {
    assert.equal(plainCourt(serveState, Number(k) * 80), exp, `Serve tick ${k}`);
  }
  // Mirrored Serve (right active) has hit on right paddle at tick 0
  assert.equal(plainCourt({ ...serveState, fromLeft: false }, 0)[25], '█');
  assert.equal(plainCourt({ ...serveState, fromLeft: false }, 38 * 80)[25], '▕');

  // 2.2 Return (right reviewer, orange author ball)
  const returnState = { mode: 'return', name: 'ChatGPT', color: 'green', ballColor: 'orange', fromLeft: false, step: 'Reviewing' };
  const returnStrips = {
    17: '▌            ┊       ⠐⠐⠶ ▕',
    0:  '▌            ┊        ⠐⠂⠶█',
    1:  '▌            ┊        ⠰⠆⠂▐',
    9:  '▌            │⠶⠒         ▐',
  };
  for (const [k, exp] of Object.entries(returnStrips)) {
    assert.equal(plainCourt(returnState, Number(k) * 80), exp, `Return tick ${k}`);
  }
  // Author's ball color preserved in Return (orange 209 for ball, green 42 for right paddle)
  const retColored = courtFrame(returnState, 0, C256);
  assert.ok(retColored.includes('\x1b[38;5;209m⠶\x1b[0m'), 'Return ball keeps author color');
  assert.ok(retColored.includes('\x1b[38;5;42m█\x1b[0m'), 'Return paddle uses reviewer color');

  // 2.3 Drill (tool use: out and in)
  const drillOut = { mode: 'tool', name: 'Claude', color: 'orange', fromLeft: true, toolDir: 'out', step: 'Running npm test' };
  const drillStrips = {
    0: '▌⣤⡀   ⡀   ⡀  ┊           ▐',
    1: '▌⣤⢀   ⢀   ⢀  ┊           ▐',
    2: '▌⣤ ⡀   ⡀   ⡀ ┊           ▐',
    4: '▌⣤  ⡀   ⡀   ⡀┊           ▐',
    6: '▌⣤   ⡀   ⡀   ┊           ▐',
  };
  for (const [k, exp] of Object.entries(drillStrips)) {
    assert.equal(plainCourt(drillOut, Number(k) * 80), exp, `Drill out tick ${k}`);
  }
  // Reversed direction (in) flows toward the paddle
  const drillIn = { ...drillOut, toolDir: 'in' };
  assert.equal(plainCourt(drillIn, 0), '▌⣤⡀   ⡀   ⡀  ┊           ▐');
  assert.equal(plainCourt(drillIn, 80), '▌⣤   ⢀   ⢀   ┊           ▐');

  // 2.4 Timeout (rate limit)
  const timeoutKnown = r => ({ mode: 'limit', name: 'Claude', color: 'orange', fromLeft: true, limitRatio: r, limitRemainingSec: 252 });
  assert.equal(plainCourt(timeoutKnown(1.0), 0), '▏⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀┊⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣤▐');
  assert.equal(plainCourt(timeoutKnown(0.5), 0), '▏⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣤┊           ▐');
  assert.equal(plainCourt(timeoutKnown(0.1), 0), '▏⣀⣀⣤         ┊           ▐');
  // Breathing alternation every 1000 ms (⣤ -> ⣶)
  assert.ok(plainCourt(timeoutKnown(0.5), 0).includes('⣤'));
  assert.ok(plainCourt(timeoutKnown(0.5), 1000).includes('⣶'));
  // Unknown reset time: no floor line, ball breathes beside net
  const timeoutUnknown = { mode: 'limit', name: 'Claude', color: 'orange', fromLeft: true };
  assert.equal(plainCourt(timeoutUnknown, 0), '▏           ⣤┊           ▐');
  assert.equal(plainCourt(timeoutUnknown, 1000), '▏           ⣶┊           ▐');
  // Text formatting: "limit" in accent, countdown shown
  const timeoutLine = frame(timeoutKnown(0.5), 0, C256);
  assert.ok(timeoutLine.includes('\x1b[38;5;221mlimit\x1b[0m'), 'Timeout highlights limit in accent');
  assert.ok(stripAnsi(timeoutLine).includes('Claude  limit · resumes in 4m 12s'), stripAnsi(timeoutLine));

  // 2.5 Develop (image generation)
  const devState = { mode: 'image', name: 'ChatGPT', color: 'green', fromLeft: true, step: 'Generating image' };
  assert.equal(plainCourt(devState, 6 * 80), '▌⢁⢁⢁⢁⢁⢁⣿                 ▐');
  assert.equal(plainCourt(devState, (24 + 6) * 80), '▌⢕⢕⢕⢕⢕⢕⣿⢁⢁⢁⢁⢁⢁⢁⢁⢁⢁⢁⢁⢁⢁⢁⢁⢁▐');
  assert.equal(plainCourt(devState, 96 * 80), '▌' + '⣿'.repeat(24) + '▐');

  // 2.6 Doubles (plan with 4 players, 1 busy, 0 busy)
  const doubles4 = {
    mode: 'plan',
    step: 'Gemini: reading files',
    players: [
      { id: 'claude', name: 'Claude', color: 'orange', state: 'busy' },
      { id: 'codex', name: 'ChatGPT', color: 'green', state: 'busy' },
      { id: 'gemini', name: 'Gemini', color: 'blue', state: 'idle' },
      { id: 'openrouter', name: 'OpenRouter', color: 'purple', state: 'idle' },
    ],
  };
  assert.equal(plainCourt(doubles4, 0), '▌⠶      │        │       ▐');
  assert.equal(plainCourt(doubles4, 3 * 80), '▌ ⠰⠆    │        │       ▐');
  assert.equal(plainCourt(doubles4, 4 * 80), '▌   ⠶   │        │       ▐');
  assert.equal(plainCourt(doubles4, 8 * 80), '▌      ⠶┃        │       ▐');
  assert.ok(stripAnsi(frame(doubles4, 0, { ...C256, columns: 100 })).includes('plan · 2 of 4 working · Gemini: reading files'));
  assert.ok(displayWidth(frame(doubles4, 0, C256)) <= 79);
  // One busy player: 960 ms cycle, 3 cells out and back
  const doubles1 = { mode: 'plan', players: [
    { id: 'a', name: 'Claude', color: 'orange', state: 'busy' },
    { id: 'b', name: 'ChatGPT', color: 'green', state: 'idle' },
    { id: 'c', name: 'Gemini', color: 'blue', state: 'idle' },
  ] };
  assert.equal(plainCourt(doubles1, 0), plainCourt(doubles1, 960));
  assert.notEqual(plainCourt(doubles1, 0), plainCourt(doubles1, 480));
  // Zero busy players: bobs at center
  const doubles0 = { mode: 'plan', players: [
    { id: 'a', name: 'Claude', color: 'orange', state: 'idle' },
    { id: 'b', name: 'ChatGPT', color: 'green', state: 'idle' },
    { id: 'c', name: 'Gemini', color: 'blue', state: 'idle' },
  ] };
  assert.equal(plainCourt(doubles0, 0), plainCourt(doubles0, 640));
  assert.notEqual(plainCourt(doubles0, 0), plainCourt(doubles0, 160));

  // 2.7 Point and Game flourishes
  const pointState = { mode: 'point', name: 'ChatGPT', color: 'green', scorerSide: 'right', scorerColor: 'green', pts: { left: 1, right: 2 }, step: 'Point ChatGPT' };
  const pointStrips = [
    '▌            ┊          ⠶█',
    '▌            ┊ ⠶⠒⠒⠒⠒     ▐',
    '▌    ⠶⠒⠒⠒⠒   ┊           ▐',
    '▏            ┊           █',
    '▏          1 ┊ 2         █',
  ];
  for (let i = 0; i < pointStrips.length; i++) {
    assert.equal(plainCourt(pointState, i * 80), pointStrips[i], `Point P${i + 1}`);
  }
  assert.ok(courtFrame(pointState, 320, C256).includes('\x1b[1;38;5;221m2\x1b[0m'), 'Point scorer score is bold accent');

  const gameState = { mode: 'game', name: 'Claude', color: 'orange', scorerSide: 'left', scorerColor: 'orange', pts: { left: 2, right: 1 }, step: 'Game' };
  const gameStrips = [
    '▌            ┊          ⠶▐',
    '▌            ┊    ⣤      ▐',
    '▌            ┊⣤          ▐',
    '█          2 ┊ 1         █',
  ];
  for (let i = 0; i < gameStrips.length; i++) {
    assert.equal(plainCourt(gameState, i * 80), gameStrips[i], `Game G${i + 1}`);
  }
  assert.ok(courtFrame(gameState, 240, C256).includes('\x1b[1;38;5;221m2\x1b[0m'), 'Game winner score is bold accent');
  // Point and Game flourishes hide the timer at all widths
  for (const cols of [80, 60, 40, 25, 15]) {
    assert.ok(!stripAnsi(frame({ ...pointState, timerMs: 0 }, 0, { ...C256, columns: cols })).includes('0s'), `Point hides timer at ${cols} cols`);
    assert.ok(!stripAnsi(frame({ ...gameState, timerMs: 0 }, 0, { ...C256, columns: cols })).includes('0s'), `Game hides timer at ${cols} cols`);
  }
  ok('pong-anim: all 7 animations match Section 2 braille strips exactly');

  // 3. Deterministic snapshots across 3 tiers x 3 color modes + cycle periodicity + color/style rules
  const periodicCases = [
    { state: { ...serveState, timerMs: 41000 }, cycle: CYCLES.serve, step: 80 },
    { state: { ...returnState, timerMs: 12000 }, cycle: CYCLES.return, step: 80 },
    { state: { ...drillOut, timerMs: 5000 }, cycle: CYCLES.tool, step: 80 },
    { state: { ...drillIn, timerMs: 5000 }, cycle: CYCLES.tool, step: 80 },
    { state: { ...timeoutUnknown, timerMs: 5000 }, cycle: CYCLES.limit, step: 500 },
    { state: { ...devState, timerMs: 8000 }, cycle: CYCLES.image, step: 80 },
    { state: { ...doubles4, timerMs: 15000 }, cycle: doublesCycleMs(doubles4.players), step: 80 },
  ];

  for (const tier of ['braille', 'blocks', 'ascii']) {
    for (const color of ['none', '256', 'truecolor']) {
      const caps = { columns: 80, tier, color, theme: 'dark' };
      for (const { state, cycle, step } of periodicCases) {
        const snapA = [];
        const snapB = [];
        for (let t = 0; t < cycle; t += step) {
          const f1 = frame(state, t, caps);
          const f2 = frame(state, t + cycle, caps);
          assert.equal(f1, f2, `Periodicity failed: mode=${state.mode} tier=${tier} color=${color} t=${t}`);
          assert.ok(!f1.includes('\u2800'), 'Never emit U+2800 blank braille');
          assert.ok(!f1.includes('\n') && !f1.includes('\r'), 'Frame never contains CR/LF');
          assert.ok(!/\x1b\[(?:1;)?97m/.test(f1), 'Never use explicit white 97');
          assert.ok(!/\x1b\[2m/.test(f1), 'Never use SGR 2 dim');
          assert.ok(Buffer.byteLength(f1, 'utf8') <= 400, `Frame > 400 bytes: ${Buffer.byteLength(f1, 'utf8')} (${state.mode} ${tier} ${color})`);
          if (color === 'none') assert.ok(!/\x1b\[[0-9;]*m/.test(f1), 'NO_COLOR has no SGR codes');
          if (color === 'truecolor') assert.ok(f1.includes('\x1b[38;2;'), 'truecolor emits 24-bit SGR');
          if (color === '256') assert.ok(f1.includes('\x1b[38;5;'), '256 emits 8-bit SGR');
          snapA.push(visEsc(f1));
          snapB.push(visEsc(frame(state, t, caps)));
        }
        // Determinism: identical snapshots on repeat
        assert.deepEqual(snapA, snapB);
      }
    }
  }

  // Verify fixed-time snapshot strings with visible escapes for dark 256, light 256, truecolor dark, and NO_COLOR
  const snap256Dark = visEsc(frame({ ...serveState, step: 'Reading lib/ui.js', timerMs: 41000 }, 160, { columns: 80, tier: 'braille', color: '256', theme: 'dark' }));
  assert.equal(
    snap256Dark,
    '  \\x1b[1;38;5;209m▌\\x1b[0m\\x1b[38;5;245m⠂⠐\\x1b[0m \\x1b[38;5;209m⠶\\x1b[0m        \\x1b[38;5;245m┊\\x1b[0m           \\x1b[38;5;245m▐\\x1b[0m  \\x1b[38;5;209mClaude\\x1b[0m  \\x1b[38;5;245m  41s\\x1b[0m  Reading lib/ui.js'
  );
  const snap256Light = visEsc(frame({ ...serveState, step: 'Reading lib/ui.js', timerMs: 41000 }, 160, { columns: 80, tier: 'braille', color: '256', theme: 'light' }));
  assert.ok(snap256Light.includes('\\x1b[1;38;5;166m▌\\x1b[0m') && snap256Light.includes('\\x1b[38;5;243m  41s\\x1b[0m'));
  const snapTruecolor = visEsc(frame({ ...serveState, step: 'Reading lib/ui.js', timerMs: 41000 }, 160, { columns: 80, tier: 'braille', color: 'truecolor', theme: 'dark' }));
  assert.ok(snapTruecolor.includes('\\x1b[1;38;2;255;135;95m▌\\x1b[0m') && snapTruecolor.includes('\\x1b[38;2;138;138;138m  41s\\x1b[0m'));
  // New step bold flash: bold for 0..479 ms, normal at 480 ms
  const boldStep = frame({ ...serveState, step: 'New step', stepChangedAt: 1000 }, 1400, C256);
  const normalStep = frame({ ...serveState, step: 'New step', stepChangedAt: 1000 }, 1480, C256);
  assert.ok(boldStep.includes('\x1b[1mNew step\x1b[0m'), 'New step shows bold for 480 ms');
  assert.ok(!normalStep.includes('\x1b[1mNew step\x1b[0m') && normalStep.includes('New step'), 'Step returns to normal after 480 ms');
  ok('pong-anim: deterministic snapshots, 3 tiers x 3 color modes, themes, bold flash and cycle periodicity');

  // 4. NO_COLOR, blocks and ascii tier specifics + capability detection
  const noColorServe = frame({ ...serveState, timerMs: 41000 }, 160, { columns: 80, tier: 'braille', color: 'none' });
  assert.ok(!/\x1b/.test(noColorServe), 'NO_COLOR has zero escape characters');
  assert.ok(noColorServe.startsWith('  ▌⠂⠐ ⠶        ┊           ▕  Claude    41s'), `NO_COLOR thin idle paddle: ${noColorServe}`);
  // NO_COLOR in limit mode keeps idle paddle solid so active thin paddle stays readable by shape
  const noColorLimitL = courtFrame(timeoutKnown(0.5), 0, { columns: 80, tier: 'braille', color: 'none' });
  assert.equal(noColorLimitL[0], '▏', 'NO_COLOR limit active left paddle is thin');
  assert.equal(noColorLimitL[25], '▐', 'NO_COLOR limit idle right paddle stays solid');
  const noColorLimitR = courtFrame({ ...timeoutKnown(0.5), fromLeft: false }, 0, { columns: 80, tier: 'braille', color: 'none' });
  assert.equal(noColorLimitR[0], '▌', 'NO_COLOR limit idle left paddle stays solid');
  assert.equal(noColorLimitR[25], '▕', 'NO_COLOR limit active right paddle is thin');
  const noColorLimitReduced = courtFrame(timeoutKnown(0.5), 0, { columns: 80, tier: 'braille', color: 'none', reducedMotion: true });
  assert.equal(noColorLimitReduced[0], '▏');
  assert.equal(noColorLimitReduced[25], '▐');

  // Blocks tier glyphs per animation
  const blocksCaps = { columns: 80, tier: 'blocks', color: 'none' };
  assert.ok(courtFrame(serveState, 0, blocksCaps).includes('▄'));
  assert.ok(courtFrame(serveState, 3 * 80, blocksCaps).includes('▀'));
  assert.ok(courtFrame(drillOut, 0, blocksCaps).includes('▁'));
  assert.ok(courtFrame(timeoutKnown(0.5), 0, blocksCaps).includes('▁') && courtFrame(timeoutKnown(0.5), 0, blocksCaps).includes('▄'));
  assert.ok(courtFrame(devState, 6 * 80, blocksCaps).includes('░') && courtFrame(devState, 30 * 80, blocksCaps).includes('▒'));
  assert.ok(courtFrame(devState, 54 * 80, blocksCaps).includes('▓') && courtFrame(devState, 96 * 80, blocksCaps).includes('█'));
  assert.ok(courtFrame(doubles4, 0, blocksCaps).includes('▄'));
  assert.ok(courtFrame(pointState, 80, blocksCaps).includes('─'));

  // ASCII tier glyphs and separators must be pure ASCII across all modes, widths, and stop.text()
  const asciiCaps = { columns: 80, tier: 'ascii', color: 'none' };
  const asciiStates = [
    serveState,
    { ...serveState, writingWords: 42 },
    returnState,
    drillOut,
    timeoutKnown(0.5),
    timeoutUnknown,
    devState,
    doubles4,
    pointState,
    gameState,
    { ...serveState, name: 'Café', step: 'Reading résumé.txt 📄' },
    { ...doubles4, step: 'Reading résumé.txt 📄' },
  ];
  for (const st of asciiStates) {
    const cf = courtFrame(st, 80, asciiCaps);
    assert.ok(/^[\x20-\x7e]+$/.test(cf), `ASCII court must be pure ASCII for ${st.mode}: ${JSON.stringify(cf)}`);
    for (const cols of [10, 20, 30, 40, 60, 80, 120]) {
      const full = stripAnsi(frame(st, 80, { columns: cols, tier: 'ascii', color: '256' }));
      assert.ok(/^[\x20-\x7e]+$/.test(full), `ASCII full line must be pure ASCII for ${st.mode} at ${cols} cols: ${JSON.stringify(full)}`);
    }
  }
  assert.ok(frame(doubles4, 0, { columns: 100, tier: 'ascii', color: 'none' }).includes('plan - 2 of 4 working - Gemini: reading files'));
  assert.ok(frame(timeoutKnown(0.5), 0, asciiCaps).includes('limit - resumes in 4m 12s'));
  assert.ok(frame(timeoutUnknown, 0, asciiCaps).includes('limit - waiting'));
  assert.ok(frame({ ...serveState, writingWords: 12 }, 0, asciiCaps).includes('Writing - 12 words'));
  {
    const clk = makeClock();
    const tty = makeFakeTTY(80);
    const drv = createRally({ ...clk, out: tty, env: { SPAR_GLYPHS: 'ascii', NO_COLOR: '1' }, proc: new EventEmitter() });
    const stop = drv.rally({ id: 'claude', name: 'Claude', color: 'orange' }, true);
    stop.text('one two three four');
    stop.tick();
    const line = tty.writes.at(-1).replace(/^\r|\x1b\[K$/g, '');
    assert.ok(/^[\x20-\x7e]+$/.test(line), `ASCII stop.text() must be pure ASCII: ${JSON.stringify(line)}`);
    assert.ok(line.includes('Writing - 4 words'), line);
    stop();

    const planStop = drv.rally({ id: 'claude', name: 'Claude', color: 'orange' }, true, {
      mode: 'plan',
      players: [{ id: 'claude', name: 'Claude', color: 'orange', state: 'busy' }],
    });
    planStop.text('one two three');
    planStop.tick();
    const planLine = tty.writes.at(-1).replace(/^\r|\x1b\[K$/g, '');
    assert.ok(/^[\x20-\x7e]+$/.test(planLine), `ASCII plan stop.text() must be pure ASCII: ${JSON.stringify(planLine)}`);
    assert.ok(planLine.includes('plan - 1 of 1 working - Writing - 3 words'), planLine);
    planStop();
  }
  assert.ok(courtFrame(serveState, 0, asciiCaps).includes('|') && courtFrame(serveState, 0, asciiCaps).includes(':') && courtFrame(serveState, 0, asciiCaps).includes('o'));
  assert.ok(courtFrame(drillOut, 0, asciiCaps).includes('.'));
  assert.ok(courtFrame(timeoutKnown(0.5), 0, asciiCaps).includes('_'));
  assert.ok(courtFrame(pointState, 80, asciiCaps).includes('-'));

  // Capability detection rules
  assert.equal(detectCaps({ env: { NO_COLOR: '1' }, isTTY: true }).color, 'none');
  assert.equal(detectCaps({ env: { COLORTERM: 'truecolor' }, isTTY: true }).color, 'truecolor');
  assert.equal(detectCaps({ env: { COLORTERM: '24bit' }, isTTY: true }).color, 'truecolor');
  assert.equal(detectCaps({ env: {}, isTTY: true }).color, '256');
  assert.equal(detectCaps({ env: { COLORFGBG: '0;15' }, isTTY: true }).theme, 'light');
  assert.equal(detectCaps({ env: { COLORFGBG: '0;7' }, isTTY: true }).theme, 'light');
  assert.equal(detectCaps({ env: { COLORFGBG: '15;0' }, isTTY: true }).theme, 'dark');
  assert.equal(detectCaps({ env: { SPAR_THEME: 'light' }, isTTY: true }).theme, 'light');
  assert.equal(detectCaps({ env: {}, isTTY: true, platform: 'win32' }).tier, 'blocks');
  assert.equal(detectCaps({ env: { WT_SESSION: '1' }, isTTY: true, platform: 'win32' }).tier, 'braille');
  assert.equal(detectCaps({ env: { TERM_PROGRAM: 'vscode' }, isTTY: true, platform: 'win32' }).tier, 'braille');
  assert.equal(detectCaps({ env: { TERM: 'linux' }, isTTY: true, platform: 'linux' }).tier, 'blocks');
  assert.equal(detectCaps({ env: { LC_ALL: 'C' }, isTTY: true, platform: 'darwin' }).tier, 'ascii');
  assert.equal(detectCaps({ env: { SPAR_GLYPHS: 'ascii', LANG: 'en_US.UTF-8' }, isTTY: true }).tier, 'ascii');
  assert.equal(detectCaps({ env: { SPAR_ANIM: 'off' }, isTTY: true }).reducedMotion, true);
  assert.equal(detectCaps({ env: { TERM: 'dumb' }, isTTY: true }).reducedMotion, true);
  assert.equal(detectCaps({ env: { CI: 'true' }, isTTY: true }).reducedMotion, true);
  assert.equal(detectCaps({ env: { CI: '1' }, isTTY: true }).reducedMotion, true);
  assert.equal(detectCaps({ env: { CI: 'false' }, isTTY: true }).reducedMotion, false);
  assert.equal(detectCaps({ env: { CI: 'FALSE' }, isTTY: true }).reducedMotion, false);
  assert.equal(detectCaps({ env: { CI: '0' }, isTTY: true }).reducedMotion, false);
  assert.equal(detectCaps({ env: {}, isTTY: true, noAnim: true }).reducedMotion, true);
  ok('pong-anim: NO_COLOR, blocks/ascii tiers, theme and capability detection');

  // 5. Width tiers (80, 60, 40, 20, 10) + exhaustive 10..200 columns + CJK/emoji/control/500-char sanitization
  const widthState = { mode: 'serve', name: 'Claude', color: 'orange', fromLeft: true, step: 'Reading lib/ui.js', timerMs: 41000 };
  const f80 = stripAnsi(frame(widthState, 0, { columns: 80, tier: 'braille', color: 'none' }));
  const f60 = stripAnsi(frame(widthState, 0, { columns: 60, tier: 'braille', color: 'none' }));
  const f40 = stripAnsi(frame(widthState, 0, { columns: 40, tier: 'braille', color: 'none' }));
  const f20 = stripAnsi(frame(widthState, 0, { columns: 20, tier: 'braille', color: 'none' }));
  const f10 = stripAnsi(frame(widthState, 0, { columns: 10, tier: 'braille', color: 'none' }));
  assert.equal(f80.match(/^  (.+?)  Claude/)[1].length, 26, '80 cols -> W=24 + 2 paddles');
  assert.equal(f60.match(/^  (.+?)  Claude/)[1].length, 18, '60 cols -> W=16 + 2 paddles');
  assert.equal(f40.match(/^  (.+?)  Claude/)[1].length, 12, '40 cols -> W=10 + 2 paddles');
  assert.ok(f20.startsWith('● Claude  41s'), `20 cols layout: ${f20}`);
  assert.ok(displayWidth(f10) <= 9 && f10.includes('41s'), `10 cols layout: ${f10}`);

  const nastyStep = '\x1b[31m日本語テスト\x1b[0m\t🚀🎉👨‍👩‍👧‍👦\x07\x00\nline2 ' + 'x'.repeat(500);
  const nastyStates = [
    { ...serveState, step: nastyStep },
    { ...returnState, step: nastyStep },
    { ...drillOut, step: nastyStep },
    { ...timeoutKnown(0.5), step: nastyStep },
    { ...devState, step: nastyStep },
    { ...doubles4, step: nastyStep },
    { ...pointState, step: nastyStep },
    { ...gameState, step: nastyStep },
  ];
  for (let cols = 10; cols <= 200; cols++) {
    for (const st of nastyStates) {
      const out = frame(st, 160, { columns: cols, tier: 'braille', color: '256' });
      const w = displayWidth(out);
      assert.ok(w <= cols - 1, `Width ${w} > ${cols - 1} for mode=${st.mode} at cols=${cols}`);
      assert.ok(!out.includes('\n') && !out.includes('\r'), 'No newlines in sanitized frame');
      assert.ok(!out.includes('\x07') && !out.includes('\x00') && !out.includes('\t'), 'Controls stripped');
      assert.ok(!out.includes('\x1b[31m'), 'Embedded ANSI stripped from step text');
    }
  }
  const turned = frame({ ...widthState, step: 'Reading \u{61c}maple.js' }, 0, { columns: 80, tier: 'braille', color: 'none' });
  assert.ok(turned.includes('Reading maple.js'), JSON.stringify(turned));
  const progress = 'Qwen is thinking (about 22045 tokens, 360 s)';
  const localLine = frame({ name: 'Qwen', step: progress, fullStep: true }, 360000, { columns: 80 });
  assert.ok(localLine.endsWith(progress), localLine);
  assert.equal(localLine.match(/Qwen/g).length, 1);
  ok('pong-anim: width tiers (80/60/40/20/10), exhaustive 10..200 columns, CJK/emoji/control sanitization');

  // 6. Reduced motion, non-TTY, resize mid-animation, say() interleave, mode switching, no-write when unchanged
  {
    // Reduced motion: static court, 1000 ms tick, no write within same second, no flourish
    const clk = makeClock();
    const tty = makeFakeTTY(80);
    const proc = new EventEmitter();
    const drv = createRally({ ...clk, out: tty, env: { SPAR_ANIM: 'off', SPAR_GLYPHS: 'braille' }, proc });
    const stop = drv.rally({ id: 'claude', name: 'Claude', color: 'orange' }, true);
    assert.equal(clk.activeTimeouts()[0].ms, REDUCED_TICK_MS, 'Reduced motion ticks every 1000 ms');
    const writesAfterStart = tty.writes.length;
    clk.advance(500);
    assert.equal(tty.writes.length, writesAfterStart, 'No write when frame unchanged');
    clk.advance(500); // t = 1000 ms -> timer changes 0s -> 1s
    assert.equal(tty.writes.length, writesAfterStart + 1, 'Redraws at 1s when timer changes');
    assert.equal(stripAnsi(tty.writes[writesAfterStart - 1]).trim().slice(0, 26), '▌⠶           ┊           ▐');
    assert.equal(stripAnsi(tty.writes[writesAfterStart]).trim().slice(0, 26), '▌⠶           ┊           ▐');
    stop();
    // Flourish skipped on reduced motion
    const beforeFl = tty.writes.length;
    await drv.flourish('point', { scorer: { name: 'Claude', color: 'orange' }, scorerSide: 'left', pts: { left: 1, right: 0 } });
    assert.equal(tty.writes.length, beforeFl, 'Reduced motion skips flourish');
  }

  {
    // Non-TTY: unchanged plain line, no \r, no \x1b, flourish skipped
    const clk = makeClock();
    const writes = [];
    const pipe = { isTTY: false, write: s => { writes.push(String(s)); return true; } };
    const drv = createRally({ ...clk, out: pipe, env: { SPAR_GLYPHS: 'braille' }, proc: new EventEmitter() });
    const stop = drv.rally({ id: 'claude', name: 'Claude', color: 'orange' }, true);
    stop.step('reading file');
    stop.text('one two three');
    stop.mode('tool', { dir: 'in' });
    clk.advance(5000);
    stop();
    await drv.flourish('game', { scorer: { name: 'Claude', color: 'orange' }, scorerSide: 'left', pts: { left: 1, right: 0 } });
    assert.deepEqual(writes, ['  Claude is thinking…\n']);
    const asciiWrites = [];
    createRally({ out: { write: s => asciiWrites.push(s) }, env: { SPAR_GLYPHS: 'ascii' } })
      .rally({ name: 'Café' });
    assert.deepEqual(asciiWrites, ['  Caf? is thinking...\n']);
    assert.ok(!writes.join('').includes('\r') && !writes.join('').includes('\x1b'));
  }

  {
    // Resize mid-animation + say() clears line first and next tick redraws + unchanged frame skips write
    const clk = makeClock();
    const tty = makeFakeTTY(80);
    const proc = new EventEmitter();
    const drv = createRally({ ...clk, out: tty, env: { NO_COLOR: '1', SPAR_GLYPHS: 'braille' }, proc });
    const stop = drv.rally({ id: 'claude', name: 'Claude', color: 'orange' }, true);
    assert.ok(tty.writes[0].includes('\x1b[?25l'), 'Hides cursor on start');
    assert.equal(clk.unrefCount(), 1, 'Timer is unreffed');

    // Calling tick() at the exact same clock time does not write again
    const count0 = tty.writes.length;
    stop.tick();
    assert.equal(tty.writes.length, count0, 'No write when frame is unchanged');

    // say() clears active line first, then writes message, then next tick redraws
    drv.say('  hello world');
    assert.equal(tty.writes[count0], '\r\x1b[K');
    assert.equal(tty.writes[count0 + 1], '  hello world\n');
    const countAfterSay = tty.writes.length;
    stop.tick(); // even at same timestamp, invalidated frame redraws
    assert.equal(tty.writes.length, countAfterSay + 1, 'Next tick redraws after say()');

    // Mid-animation resize: 80 -> 40 -> 20
    tty.columns = 40;
    tty.emit('resize');
    const last40 = tty.writes.at(-1);
    assert.ok(displayWidth(last40.replace(/^\r|\x1b\[K$/g, '')) <= 39);
    tty.columns = 20;
    clk.advance(80);
    const last20 = tty.writes.at(-1);
    assert.ok(last20.includes('● Claude'), `Resized to 20 cols: ${visEsc(last20)}`);

    stop();
    assert.ok(tty.writes.at(-1).includes('\x1b[?25h') && tty.writes.at(-1).includes('\r\x1b[K'), 'stop() clears line and restores cursor');
  }

  {
    // Mode switching: 400 ms min dwell, switches at contact or 800 ms max delay, limit switches interval to 500 ms
    const clk = makeClock();
    const tty = makeFakeTTY(80);
    const proc = new EventEmitter();
    const drv = createRally({ ...clk, out: tty, env: { NO_COLOR: '1', SPAR_GLYPHS: 'braille' }, proc });
    const stop = drv.rally({ id: 'claude', name: 'Claude', color: 'orange' }, true, { mode: 'serve' });

    // Brief tool call at t=160 ms, cancelled back to serve at t=320 ms -> never flickers to tool
    clk.advance(160);
    stop.mode('tool', { dir: 'out' });
    clk.advance(160); // t=320 ms (< 400 ms dwell)
    assert.ok(!tty.writes.at(-1).includes('⡀'), 'Min dwell 400 ms prevents immediate flicker');
    stop.mode('serve');
    clk.advance(160); // t=480 ms
    assert.ok(!tty.writes.at(-1).includes('⡀'), 'Cancelled pending mode never shows');

    // Request tool mode at t=560 ms (dwell >= 400 ms, next serve contact is far away at t=3200 ms)
    // Repeated tool requests must not push out the 800 ms cap (commits at t=560 + 800 = 1360 ms).
    clk.advance(80); // t=560
    stop.mode('tool', { dir: 'out' });
    clk.advance(240); // t=800
    stop.mode('tool', { dir: 'out' });
    clk.advance(480); // t=1280 (720 ms since first request, < 800 ms)
    stop.mode('tool', { dir: 'out' });
    assert.ok(!tty.writes.at(-1).includes('⣤'), 'Waits up to 800 ms for contact');
    clk.advance(80); // t=1360 (800 ms since first request -> commits!)
    assert.ok(tty.writes.at(-1).includes('⣤'), `Commits after 800 ms max delay: ${tty.writes.at(-1)}`);

    // Switch to limit after 400 ms dwell -> timer delay changes to 500 ms
    clk.advance(400);
    stop.mode('limit', { limitDurationMs: 60000 });
    clk.advance(80);
    assert.equal(clk.activeTimeouts()[0].ms, LIMIT_TICK_MS, 'Limit animation ticks every 500 ms');

    stop();
  }

  {
    // Must fix 1: mid-rally rate-limit countdown drains accurately and resets on re-entry
    const clk = makeClock(100000);
    const tty = makeFakeTTY(80);
    const drv = createRally({ ...clk, out: tty, env: { NO_COLOR: '1', SPAR_GLYPHS: 'braille' }, proc: new EventEmitter() });
    const stop = drv.rally({ id: 'claude', name: 'Claude', color: 'orange' }, true, { mode: 'serve' });
    // Work for ~5 minutes (300,800 ms = 94 * 3200 ms, exact serve contact)
    clk.advance(300800);
    const limitStart1 = clk.now();
    stop.mode('limit', { resumeAt: limitStart1 + 60000 });
    assert.ok(tty.writes.at(-1).includes('limit · resumes in 1m 00s'), `Mid-rally limit renders immediately: ${tty.writes.at(-1)}`);
    assert.ok(tty.writes.at(-1).includes('▏⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀┊⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣤▐'), `Mid-rally floor starts full: ${tty.writes.at(-1)}`);

    clk.advance(30000);
    assert.ok(tty.writes.at(-1).includes('limit · resumes in 30s'), `Mid-rally limit halfway: ${tty.writes.at(-1)}`);
    assert.ok(tty.writes.at(-1).includes('▏⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣤┊           ▐'), `Mid-rally floor halfway: ${tty.writes.at(-1)}`);

    clk.advance(30000);
    assert.ok(tty.writes.at(-1).includes('limit · resumes in 0s'), `Mid-rally limit drained: ${tty.writes.at(-1)}`);
    assert.ok(tty.writes.at(-1).includes('▏⣤           ┊           ▐'), `Mid-rally floor drained: ${tty.writes.at(-1)}`);

    // Recover to serve, work 2 minutes, hit a second rate limit -> limitStartedAt must reset
    stop.mode('serve');
    clk.advance(121600); // 38 * 3200 ms, back at serve contact
    const limitStart2 = clk.now();
    stop.mode('limit', { resumeAt: limitStart2 + 40000 });
    assert.ok(tty.writes.at(-1).includes('limit · resumes in 40s'), `Second limit start: ${tty.writes.at(-1)}`);
    assert.ok(tty.writes.at(-1).includes('▏⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀┊⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣤▐'), `Second limit floor full: ${tty.writes.at(-1)}`);
    clk.advance(20000);
    assert.ok(tty.writes.at(-1).includes('limit · resumes in 20s'), `Second limit halfway: ${tty.writes.at(-1)}`);

    // Explicit earlier limitStartedAt still computes exact remaining time from wall clock (t0 + t)
    const earlierFrame = stripAnsi(frame({
      mode: 'limit', name: 'Claude', color: 'orange', fromLeft: true,
      t0: 100000, modeStartMs: 300800, limitStartedAt: 390800, resumeAt: 450800,
    }, 300800, { columns: 80, tier: 'braille', color: 'none' }));
    assert.ok(earlierFrame.includes('limit · resumes in 50s'), `Earlier limitStartedAt uses absolute time: ${earlierFrame}`);
    stop();
  }

  {
    // Must fix 4: drift-free setTimeout renders every tick under late jitter, and crossed contact commits switch
    const clk = makeClock(100000);
    const tty = makeFakeTTY(80);
    const drv = createRally({ ...clk, out: tty, env: { NO_COLOR: '1', SPAR_GLYPHS: 'braille' }, proc: new EventEmitter() });
    const stop = drv.rally({ id: 'claude', name: 'Claude', color: 'orange' }, true, { mode: 'serve' });
    // Advance 45 ticks (3600 ms) with every timeout firing 9 ms late; setTimeout(80 - elapsed % 80) prevents drift.
    clk.advance(45 * 80, { jitter: 9 });
    // Tick 0 and tick 40 both show the one-tick hit glyph '█' on the left paddle.
    const hits = tty.writes.filter(w => w.includes('  █⠶⠑'));
    assert.equal(hits.length, 2, `Expected both tick 0 and tick 40 hits without skipped frames, got ${hits.length}`);
    // Verify next scheduled delay compensates for the 9 ms jitter (< 80 ms)
    assert.ok(clk.activeTimeouts()[0].ms < 80, `Expected compensated delay < 80 ms, got ${clk.activeTimeouts()[0].ms}`);
    stop();

    // Crossed-contact test: stall past tick 40 (jump from tick 39 to tick 41) commits mode switch before 800 ms cap
    const clk2 = makeClock(100000);
    const tty2 = makeFakeTTY(80);
    const drv2 = createRally({ ...clk2, out: tty2, env: { NO_COLOR: '1', SPAR_GLYPHS: 'braille' }, proc: new EventEmitter() });
    const stop2 = drv2.rally({ id: 'claude', name: 'Claude', color: 'orange' }, true, { mode: 'serve' });
    clk2.advance(39 * 80); // tick 39 rendered
    stop2.mode('tool', { dir: 'out' });
    assert.ok(!tty2.writes.at(-1).includes('⣤'), 'Not yet switched at tick 39');
    // Event loop stalls 165 ms (skips tick 40 completely, lands in tick 41; well under 800 ms cap)
    clk2.jump(165);
    stop2.tick();
    assert.ok(tty2.writes.at(-1).includes('⣤'), `Crossed contact tick 40 must commit immediately at tick 41: ${tty2.writes.at(-1)}`);
    stop2();
  }

  {
    // Mode switch commits at next active-paddle contact (tick 0 of Serve) before the 800 ms cap
    const clk = makeClock();
    const tty = makeFakeTTY(80);
    const proc = new EventEmitter();
    const drv = createRally({ ...clk, out: tty, env: { NO_COLOR: '1', SPAR_GLYPHS: 'braille' }, proc });
    const stop = drv.rally({ id: 'claude', name: 'Claude', color: 'orange' }, true, { mode: 'serve' });
    clk.advance(38 * 80); // tick 38 (3040 ms, dwell >> 400 ms)
    stop.mode('tool', { dir: 'out' });
    clk.advance(80); // tick 39 (80 ms since request) -> still serve
    assert.ok(!tty.writes.at(-1).includes('⣤'), 'Does not switch before contact');
    clk.advance(80); // tick 40 == tick 0 (contact! 160 ms since request, well before 800 ms)
    assert.ok(tty.writes.at(-1).includes('⣤'), 'Switches cleanly at active-paddle contact');
    stop();
  }

  {
    // Uncaught error in child process restores cursor and clears line via exit handler
    const throwCode = `
      const { EventEmitter } = require('events');
      const { createRally } = require(${JSON.stringify(require.resolve('../lib/pong-anim'))});
      const fakeOut = Object.assign(new EventEmitter(), {
        isTTY: true, columns: 80,
        write: s => process.stderr.write(s),
      });
      const drv = createRally({ out: fakeOut, env: { ...process.env, CI: '', SPAR_ANIM: '', SPAR_GLYPHS: 'braille' } });
      drv.rally({ id: 'claude', name: 'Claude', color: 'orange' }, true);
      throw new Error('boom');
    `;
    const r = spawnSync(process.execPath, ['-e', throwCode], { encoding: 'utf8', timeout: 5000 });
    assert.notEqual(r.status, 0);
    assert.ok(r.stderr.includes('\x1b[?25h') && r.stderr.includes('\r\x1b[K'), `Thrown error must restore cursor: ${visEsc(r.stderr)}`);
    const restoreAt = r.stderr.indexOf('\r\x1b[K\x1b[?25h');
    const traceAt = r.stderr.indexOf('Error: boom');
    assert.ok(restoreAt >= 0 && traceAt > restoreAt, `uncaughtExceptionMonitor must clear line before stack trace prints: ${visEsc(r.stderr)}`);
  }

  {
    // Cursor restored on SIGINT, SIGTERM and SIGHUP (injected proc) for both rally and flourish
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      const clk = makeClock();
      const tty = makeFakeTTY(80);
      const proc = new EventEmitter();
      const drv = createRally({ ...clk, out: tty, env: { SPAR_GLYPHS: 'braille' }, proc });
      drv.rally({ id: 'claude', name: 'Claude', color: 'orange' }, true);
      proc.emit(sig);
      assert.ok(tty.writes.join('').includes('\x1b[?25h'), `${sig} restores cursor`);
      assert.equal(clk.activeTimeouts().length, 0, `${sig} clears timer`);

      const tty2 = makeFakeTTY(80);
      const proc2 = new EventEmitter();
      const drv2 = createRally({ ...clk, out: tty2, env: { SPAR_GLYPHS: 'braille' }, proc: proc2 });
      const p = drv2.flourish('point', { scorer: { name: 'Claude', color: 'orange' }, scorerSide: 'left', pts: { left: 1, right: 0 } });
      proc2.emit(sig);
      await p;
      assert.ok(tty2.writes.join('').includes('\x1b[?25h'), `Flourish restores cursor on ${sig}`);
    }
  }

  {
    // Real child process: SIGINT restores cursor, and unreffed timer never keeps process alive
    const childCode = `
      const { EventEmitter } = require('events');
      const { createRally } = require(${JSON.stringify(require.resolve('../lib/pong-anim'))});
      const fakeOut = Object.assign(new EventEmitter(), {
        isTTY: true, columns: 80,
        write: s => process.stderr.write(s),
      });
      const drv = createRally({ out: fakeOut, env: { ...process.env, CI: '', SPAR_ANIM: '', SPAR_GLYPHS: 'braille' } });
      drv.rally({ id: 'claude', name: 'Claude', color: 'orange' }, true);
      if (process.env.MODE === 'sigint') {
        process.stdout.write('READY\\n');
        setTimeout(() => {}, 10000);
      }
      // In unref mode, nothing else keeps the event loop alive so Node must exit right away.
    `;
    if (process.platform !== 'win32') {
      const closed = spawnSync(process.execPath, ['-e', childCode + `
        process.on('exit', () => require('fs').writeSync(1, 'cleaned'));
        process.emit('SIGHUP');
      `], { encoding: 'utf8', timeout: 5000 });
      assert.equal(closed.signal, 'SIGHUP', closed.stderr);
      assert.equal(closed.stdout, 'cleaned');
    }
    const unrefRun = spawnSync(process.execPath, ['-e', childCode], {
      env: { ...process.env, MODE: 'unref' },
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.equal(unrefRun.status, 0, `Unreffed timer kept process alive: ${unrefRun.stderr}`);
    assert.ok(unrefRun.stderr.includes('\x1b[?25l') && unrefRun.stderr.includes('\x1b[?25h'), 'Exit handler restores cursor');

    // Windows cannot deliver SIGINT to a child process, so this check runs on macOS and Linux only.
    if (process.platform !== 'win32') {
    const sigRun = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', childCode], {
        env: { ...process.env, MODE: 'sigint' },
      });
      let err = '';
      child.stderr.on('data', d => { err += d; });
      child.stdout.once('data', () => child.kill('SIGINT'));
      child.on('error', reject);
      child.on('close', (code, signal) => resolve({ code, signal, err }));
    });
    assert.ok(sigRun.err.includes('\x1b[?25h') && sigRun.err.includes('\r\x1b[K'), `Child SIGINT must restore cursor: ${visEsc(sigRun.err)}`);
    }

    // Flourish runs all frames to completion even when nothing else keeps the event loop alive
    const flourishCode = `
      const { EventEmitter } = require('events');
      const { createRally } = require(${JSON.stringify(require.resolve('../lib/pong-anim'))});
      const fakeOut = Object.assign(new EventEmitter(), {
        isTTY: true, columns: 80,
        write: s => process.stderr.write(s),
      });
      const drv = createRally({ out: fakeOut, env: { ...process.env, CI: '', SPAR_ANIM: '', SPAR_GLYPHS: 'braille', TERM: 'xterm-256color' } });
      drv.flourish('point', { scorer: { name: 'ChatGPT', color: 'green' }, scorerSide: 'right', pts: { left: 1, right: 2 } })
        .then(() => process.stdout.write('DONE\\n'));
    `;
    const flRun = spawnSync(process.execPath, ['-e', flourishCode], { encoding: 'utf8', timeout: 5000 });
    assert.equal(flRun.status, 0, flRun.stderr);
    assert.equal(flRun.stdout.trim(), 'DONE', 'flourish promise must resolve before process exits');
    assert.ok(stripAnsi(flRun.stderr).includes('1 ┊ 2'), 'flourish renders final score frame');
    assert.ok(flRun.stderr.includes('\x1b[?25h'), 'flourish restores cursor on completion');
  }
  ok('pong-anim: reduced motion, non-TTY, resize, say(), mode switching, SIGINT and unref cleanup');

  // 7. CPU and performance checks (Section 4)
  {
    const caps = { columns: 80, tier: 'braille', color: 'truecolor', theme: 'dark' };
    const startCpu = process.cpuUsage();
    for (let i = 0; i < 10000; i++) {
      frame(serveState, (i % 40) * 80, caps);
    }
    const cpuDelta = process.cpuUsage(startCpu);
    const cpuMs = (cpuDelta.user + cpuDelta.system) / 1000;
    assert.ok(cpuMs < 1000, `10,000 frame() calls used ${cpuMs.toFixed(1)} ms of CPU time`);
    // 60 seconds at 12.5 fps = 750 frames; scaled from 10,000 frames must be well under 1% of 60s (600 ms)
    const est60sCpuMs = (cpuMs / 10000) * 750;
    assert.ok(est60sCpuMs < 600, `Estimated 60s CPU usage ${est60sCpuMs.toFixed(2)} ms exceeds 1% (600 ms)`);

    // 500-char CJK/emoji step text stays well under the 0.1 ms/frame budget via caching
    const heavyState = { ...serveState, step: nastyStep };
    const startHeavy = process.cpuUsage();
    for (let i = 0; i < 10000; i++) {
      frame(heavyState, (i % 40) * 80, caps);
    }
    const heavyCpu = process.cpuUsage(startHeavy);
    const heavyCpuMs = (heavyCpu.user + heavyCpu.system) / 1000;
    assert.ok(heavyCpuMs < 1000, `10,000 heavy-step frame() calls used ${heavyCpuMs.toFixed(1)} ms of CPU time`);
  }
  ok('pong-anim: 10,000 frame() calls use less than 1s of CPU and 60s CPU stays under 1%');

  // 8. Explicit mode wiring in lib/match.js (serve -> tool -> return -> point/game flourish)
  {
    const match = require('../lib/match');
    const calls = [];
    const origRally = ui.rally;
    const origFlourish = ui.flourish;
    const origSay = ui.say;
    const origBanner = ui.banner;
    const origTurnCard = ui.turnCard;
    const origScore = ui.score;
    const origLine = ui.line;
    ui.say = () => {};
    ui.banner = () => {};
    ui.turnCard = () => {};
    ui.score = () => {};
    ui.line = () => '';
    ui.rally = (agent, fromLeft, opts) => {
      const entry = { kind: 'rally', agent: agent.id, fromLeft, opts, modes: [] };
      calls.push(entry);
      const stop = () => { entry.stopped = true; };
      stop.step = () => {};
      stop.text = () => {};
      stop.mode = (k, meta) => { entry.modes.push({ kind: k, meta }); };
      stop.players = () => {};
      stop.tick = () => {};
      return stop;
    };
    ui.flourish = async (kind, opts) => {
      calls.push({ kind: 'flourish', flourishKind: kind, scorerSide: opts.scorerSide, pts: { ...opts.pts } });
    };
    try {
      let leftTurns = 0;
      const left = {
        id: 'claude', name: 'Claude', color: 'orange',
        async play({ onMode, onStep, onText }) {
          leftTurns++;
          if (leftTurns === 1) {
            onMode('tool', { dir: 'in' });
            onStep('reading file');
            onText('<answer>Draft 1</answer>');
            return { text: '<answer>Draft 1</answer>', session: 's1' };
          }
          onText('Looks good.\nVERDICT: PASS');
          return { text: 'Looks good.\nVERDICT: PASS', session: 's1' };
        },
      };
      const right = {
        id: 'codex', name: 'ChatGPT', color: 'green',
        async play({ onMode, onText }) {
          onMode('limit', { resumeAt: null });
          onMode('think');
          onText('Fixed one hole.\n<answer>Draft 2</answer>\nVERDICT: REVISE');
          return { text: 'Fixed one hole.\n<answer>Draft 2</answer>\nVERDICT: REVISE', session: 's2' };
        },
      };
      await match.play({
        task: 'test', materials: [], left: 'claude', right: 'codex',
        leftAgent: left, rightAgent: right, code: false, web: false,
        turns: 3, interactive: false, models: {}, efforts: {},
        user: 'the user', cwd: process.cwd(), noHistory: true, quiet: false,
      });
    } finally {
      ui.rally = origRally;
      ui.flourish = origFlourish;
      ui.say = origSay;
      ui.banner = origBanner;
      ui.turnCard = origTurnCard;
      ui.score = origScore;
      ui.line = origLine;
    }
    assert.equal(calls[0].kind, 'rally');
    assert.equal(calls[0].opts.mode, 'serve');
    assert.equal(calls[0].opts.ballColor, 'orange');
    assert.deepEqual(calls[0].modes[0], { kind: 'tool', meta: { dir: 'in' } });
    assert.equal(calls[0].modes[1].kind, 'serve');
    assert.equal(calls[1].kind, 'rally');
    assert.equal(calls[1].opts.mode, 'return');
    assert.equal(calls[1].opts.ballColor, 'orange', 'Review turn ball keeps author color');
    assert.equal(calls[1].modes[0].kind, 'limit');
    assert.equal(calls[1].modes[1].kind, 'return');
    assert.equal(calls[2].kind, 'flourish');
    assert.equal(calls[2].flourishKind, 'point');
    assert.equal(calls[2].scorerSide, 'right');
    assert.equal(calls[3].kind, 'rally');
    assert.equal(calls[3].opts.mode, 'return');
    assert.equal(calls[3].opts.ballColor, 'green', 'Left reviewer sees right author color');
    assert.equal(calls[4].kind, 'flourish');
    assert.equal(calls[4].flourishKind, 'game');
    assert.equal(calls[4].scorerSide, 'right');
  }
  ok('pong-anim: match.js passes explicit serve, return, tool, limit and flourish modes');

  // 8b. Must fix 2 & 3: Codex item.completed / mcp_tool_call / reasoning / limit recovery, and quiet plan callbacks
  {
    const fs = require('fs'), os = require('os');
    const { AGENTS } = require('../lib/agents');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-codex-mode-'));
    const script = path.join(tmpDir, 'fake-codex-stream.js');
    fs.writeFileSync(script, `
      const fs = require('fs');
      const args = process.argv.slice(2);
      // Like real Codex, answer the help screen spar reads before a chat turn.
      if (args[0] === 'exec' && args[1] === '--help') { console.log('--ignore-rules --ignore-user-config'); process.exit(0); }
      const outIdx = args.indexOf('-o');
      if (outIdx >= 0) fs.writeFileSync(args[outIdx + 1], 'Final reply');
      const emit = e => process.stdout.write(JSON.stringify(e) + '\\n');
      emit({ type: 'thread.started', thread_id: 'thread-mode-test' });
      emit({ type: 'error', message: 'rate limit exceeded', resets_at: '2026-12-07T12:00:00Z' });
      emit({ type: 'turn.started' });
      emit({ type: 'item.started', item: { id: 'i1', type: 'command_execution', command: 'npm test' } });
      emit({ type: 'item.completed', item: { id: 'i1', type: 'command_execution', command: 'npm test' } });
      emit({ type: 'item.started', item: { id: 'i2', type: 'web_search', query: 'node timers' } });
      emit({ type: 'item.completed', item: { id: 'i2', type: 'web_search', query: 'node timers' } });
      emit({ type: 'item.started', item: { id: 'i3', type: 'mcp_tool_call', server: 'spar_recall', tool: 'search' } });
      emit({ type: 'item.completed', item: { id: 'i3', type: 'mcp_tool_call', server: 'spar_recall', tool: 'search' } });
      emit({ type: 'item.started', item: { id: 'i4', type: 'mcp_tool_call', server: 'custom', tool: 'deploy' } });
      emit({ type: 'item.completed', item: { id: 'i4', type: 'mcp_tool_call', server: 'custom', tool: 'deploy' } });
      emit({ type: 'item.updated', item: { id: 'i5', type: 'reasoning', text: 'pondering' } });
      emit({ type: 'item.completed', item: { id: 'i5', type: 'reasoning', text: 'pondering' } });
      emit({ type: 'item.completed', item: { id: 'i6', type: 'agent_message', text: 'Final reply' } });
      emit({ type: 'turn.completed', usage: {} });
    `);
    const modes = [];
    try {
      const launch = { command: process.execPath, prefix: [script], files: [script] };
      // Chat must discard this stream. Code turns can display the full sequence of tool modes.
      await assert.rejects(AGENTS.codex.play({ prompt: 'hello', cwd: tmpDir, code: false, web: false, launch }),
        { lockdown: true });
      const res = await AGENTS.codex.play({
        prompt: 'hello',
        cwd: tmpDir,
        root: tmpDir,
        code: true,
        web: false,
        launch,
        onMode: (kind, meta) => modes.push({ kind, meta }),
      });
      assert.equal(res.text, 'Final reply');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    assert.deepEqual(
      modes.map(m => (m.meta?.dir ? `${m.kind}:${m.meta.dir}` : m.kind)),
      [
        'limit',
        'think',
        'tool:out', 'think',
        'tool:in', 'think',
        'tool:in', 'think',
        'tool:out', 'think',
        'think',
        'think',
        'think',
      ],
      `Unexpected Codex mode sequence: ${JSON.stringify(modes)}`
    );
    assert.equal(modes[0].meta.resumeAt, Date.parse('2026-12-07T12:00:00Z'));

    // Quiet match (used by spar plan) does not start a competing rally and forwards turn/step/text callbacks
    const match = require('../lib/match');
    const origRally = ui.rally;
    const origSay = ui.say;
    let rallyCalls = 0;
    const events = [];
    ui.rally = () => { rallyCalls++; return Object.assign(() => {}, { step: () => {}, text: () => {}, mode: () => {}, players: () => {}, tick: () => {} }); };
    ui.say = () => {};
    try {
      const planner = {
        id: 'claude', name: 'Claude', color: 'orange',
        async play({ onStep, onText }) {
          onStep('reading brief');
          onText('<answer>[{"id":"p1"}]</answer>');
          return { text: '<answer>[{"id":"p1"}]</answer>', session: 's1' };
        },
      };
      await match.play({
        task: 'split', materials: [], left: 'claude', right: 'claude',
        leftAgent: planner, rightAgent: planner, kind: 'plan', code: false, web: false,
        turns: 1, interactive: false, models: {}, efforts: {},
        user: 'the user', cwd: process.cwd(), noHistory: true, quiet: true,
        onTurnStart: a => events.push(`start:${a.id}`),
        onStep: (s, a) => events.push(`step:${a.id}:${s}`),
        onText: (_t, a) => events.push(`text:${a.id}`),
        onTurnEnd: a => events.push(`end:${a.id}`),
      });
    } finally {
      ui.rally = origRally;
      ui.say = origSay;
    }
    assert.equal(rallyCalls, 0, 'Quiet planner match must not call ui.rally and stop outer plan rally');
    assert.deepEqual(events, ['start:claude', 'step:claude:reading brief', 'text:claude', 'end:claude']);
  }
  ok('pong-anim: Codex item.completed/mcp_tool_call/reasoning mode transitions and quiet plan callbacks');

  // 9. CLI `spar demo animations` works cleanly on non-TTY without escapes
  {
    const r = spawnSync(process.execPath, [BIN, 'demo', 'animations'], { encoding: 'utf8', timeout: 10000 });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, '', 'demo writes nothing to stdout');
    assert.ok(!r.stderr.includes('\x1b') && !r.stderr.includes('\r'), 'non-TTY demo has no escapes or CR');
    assert.match(r.stderr, /Serve/);
    assert.match(r.stderr, /Return/);
    assert.match(r.stderr, /Drill/);
    assert.match(r.stderr, /Timeout/);
    assert.match(r.stderr, /Develop/);
    assert.match(r.stderr, /Doubles/);
    assert.match(r.stderr, /Point and Game/);

    const rAscii = spawnSync(process.execPath, [BIN, 'demo', 'animations'], {
      encoding: 'utf8',
      timeout: 10000,
      env: { ...process.env, SPAR_GLYPHS: 'ascii', NO_COLOR: '1' },
    });
    assert.equal(rAscii.status, 0, rAscii.stderr);
    assert.ok(/^[\x20-\x7e\n]+$/.test(rAscii.stderr), `ASCII demo output must be pure ASCII: ${rAscii.stderr}`);
  }
  ok('pong-anim: spar demo animations runs cleanly on stderr');
};

if (require.main === module) {
  const fs = require('fs'), os = require('os');
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-anim-home-'));
  process.env.HOME = process.env.USERPROFILE = tmpHome;
  process.on('exit', () => fs.rmSync(tmpHome, { recursive: true, force: true }));
  let count = 0;
  module.exports(m => console.log(`  ✓ ${++count}. ${m}`)).catch(e => { console.error(e); process.exit(1); });
}
