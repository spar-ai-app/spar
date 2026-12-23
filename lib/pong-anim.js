'use strict';
// Terminal motion engine for spar's status line (see docs/design/pong-animations.md).
// Pure frame(state, tMs, caps) rendering separated from the clock/IO driver createRally().

const { clean } = require('./clean');

const TICK_MS = 80;
const LIMIT_TICK_MS = 500;
const REDUCED_TICK_MS = 1000;
const MIN_DWELL_MS = 400;
const MAX_SWITCH_DELAY_MS = 800;
const STEP_BOLD_MS = 480;
const FLOURISH_HOLD_MS = 240;

const CYCLES = {
  serve: 3200,
  return: 1440,
  tool: 640,
  limit: 2000,
  image: 8320,
  point: 560,
  game: 480,
};

const SERVE_Y = [1, 1, 1, 0, 0, 0, 1, 1, 1, 2, 2, 2];

const BRAILLE_BITS = [
  [0x01, 0x08],
  [0x02, 0x10],
  [0x04, 0x20],
  [0x40, 0x80],
];

const DEVELOP_GLYPHS = {
  braille: ['⢁', '⢕', '⣝', '⣿'],
  blocks: ['░', '▒', '▓', '█'],
  ascii: ['.', ':', '#', '#'],
};

const PALETTE = {
  dark: {
    256: {
      orange: '38;5;209',
      green: '38;5;42',
      purple: '38;5;141',
      blue: '38;5;75',
      court: '38;5;245',
      accent: '38;5;221',
    },
    truecolor: {
      orange: '38;2;255;135;95',
      green: '38;2;0;215;135',
      purple: '38;2;175;135;255',
      blue: '38;2;95;175;255',
      court: '38;2;138;138;138',
      accent: '38;2;255;215;95',
    },
  },
  light: {
    256: {
      orange: '38;5;166',
      green: '38;5;28',
      purple: '38;5;92',
      blue: '38;5;26',
      court: '38;5;243',
      accent: '38;5;136',
    },
    truecolor: {
      orange: '38;2;215;95;0',
      green: '38;2;0;135;0',
      purple: '38;2;135;0;215',
      blue: '38;2;0;95;215',
      court: '38;2;118;118;118',
      accent: '38;2;175;135;0',
    },
  },
};

// Easing curves
const drag = u => 1.3 * u - 0.3 * u * u;
const easeInOutCubic = u => (u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2);
const easeOutCubic = u => 1 - Math.pow(1 - u, 3);
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const posMod = (n, m) => ((n % m) + m) % m;

// ANSI stripping, control sanitization, and Unicode display width (zero dependencies, Node 18+)
const ANSI_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const stripAnsi = s => String(s ?? '').replace(ANSI_RE, '');

// Signs without width that the shared filter keeps.
const INVISIBLE_RE = /[\u200b-\u200d\u2028\u2029\ufeff]/g;
function sanitizeText(s) {
  return clean(stripAnsi(s).replace(/[\r\n\t]+/g, ' '))
    .replace(INVISIBLE_RE, '')
    .replace(/ {2,}/g, ' ')
    .trim();
}

const SEGMENTER = typeof Intl !== 'undefined' && Intl.Segmenter
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : null;
const ZERO_WIDTH_RE = /^(?:\p{Mn}|\p{Me}|\p{Cf})+$/u;
const EMOJI_PRES_RE = /\p{Emoji_Presentation}/u;

function isEastAsianWide(cp) {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 || cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f1e6 && cp <= 0x1f1ff) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

function graphemeWidth(g) {
  if (!g) return 0;
  if (ZERO_WIDTH_RE.test(g)) return 0;
  if (g.includes('\ufe0e')) return 1;
  if (g.includes('\ufe0f') || g.includes('\u20e3')) return 2;
  if (EMOJI_PRES_RE.test(g)) return 2;
  const cp = g.codePointAt(0);
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (isEastAsianWide(cp)) return 2;
  return 1;
}

function graphemes(str) {
  if (SEGMENTER) return Array.from(SEGMENTER.segment(str), s => s.segment);
  return Array.from(str);
}

function displayWidth(str) {
  const plain = stripAnsi(str);
  let w = 0;
  for (const g of graphemes(plain)) w += graphemeWidth(g);
  return w;
}

// Keep all of a command or prompt when it needs more than one line.
function wrapWidth(text, limit) {
  let result = '', used = 0;
  for (const word of text.split(/( +)/)) {
    const units = graphemes(word);
    const width = units.reduce((sum, g) => sum + graphemeWidth(g), 0);
    if (used && width <= limit && used + width > limit) { result += '\n'; used = 0; }
    for (const g of units) {
      const size = graphemeWidth(g);
      if (used && used + size > limit) { result += '\n'; used = 0; }
      result += size > limit ? '…' : g;
      used += Math.min(limit, size);
    }
  }
  return result;
}

function truncateWidth(str, maxWidth, ellipsis = '…') {
  if (maxWidth <= 0) return '';
  const plain = String(str ?? '');
  if (displayWidth(plain) <= maxWidth) return plain;
  const ellW = displayWidth(ellipsis);
  if (maxWidth <= ellW) {
    let out = '', w = 0;
    for (const g of graphemes(ellipsis)) {
      const gw = graphemeWidth(g);
      if (w + gw > maxWidth) break;
      out += g;
      w += gw;
    }
    return out;
  }
  const budget = maxWidth - ellW;
  let out = '', w = 0;
  for (const g of graphemes(plain)) {
    const gw = graphemeWidth(g);
    if (w + gw > budget) break;
    out += g;
    w += gw;
  }
  return out.trimEnd() + ellipsis;
}

const TEXT_CACHE_LIMIT = 128;
const sanitizeCache = new Map();
const widthCache = new Map();
const truncateCache = new Map();

function cachedSanitize(s, ascii) {
  const raw = String(s ?? '');
  const key = (ascii ? 'a' : 'u') + raw;
  let val = sanitizeCache.get(key);
  if (val !== undefined) return val;
  val = sanitizeText(raw);
  if (ascii) val = val.replace(/[^\x20-\x7e]/gu, '?');
  if (sanitizeCache.size >= TEXT_CACHE_LIMIT) sanitizeCache.clear();
  sanitizeCache.set(key, val);
  return val;
}

function cachedWidth(str) {
  const s = String(str ?? '');
  let val = widthCache.get(s);
  if (val !== undefined) return val;
  val = displayWidth(s);
  if (widthCache.size >= TEXT_CACHE_LIMIT) widthCache.clear();
  widthCache.set(s, val);
  return val;
}

function cachedTruncate(str, maxWidth, ellipsis = '…') {
  if (maxWidth <= 0) return '';
  const s = String(str ?? '');
  const key = `${maxWidth}\0${ellipsis}\0${s}`;
  let val = truncateCache.get(key);
  if (val !== undefined) return val;
  val = truncateWidth(s, maxWidth, ellipsis);
  if (truncateCache.size >= TEXT_CACHE_LIMIT) truncateCache.clear();
  truncateCache.set(key, val);
  return val;
}

// Capability detection
function detectCaps({
  env = process.env,
  isTTY = true,
  platform = process.platform,
  columns = 80,
  noAnim = false,
} = {}) {
  const e = env || {};
  const noColor = e.NO_COLOR !== undefined && e.NO_COLOR !== '';
  let color = '256';
  if (!isTTY || noColor) color = 'none';
  else if (/^(?:truecolor|24bit)$/i.test(String(e.COLORTERM || ''))) color = 'truecolor';

  let theme = 'dark';
  if (/^light$/i.test(String(e.SPAR_THEME || ''))) theme = 'light';
  else if (/^dark$/i.test(String(e.SPAR_THEME || ''))) theme = 'dark';
  else if (e.COLORFGBG) {
    const parts = String(e.COLORFGBG).split(';').filter(Boolean);
    const bg = parts[parts.length - 1];
    if (bg === '7' || bg === '15') theme = 'light';
  }

  let tier = 'braille';
  const overrideGlyphs = String(e.SPAR_GLYPHS || '').toLowerCase();
  if (overrideGlyphs === 'braille' || overrideGlyphs === 'blocks' || overrideGlyphs === 'ascii') {
    tier = overrideGlyphs;
  } else {
    const loc = e.LC_ALL || e.LC_CTYPE || e.LANG || '';
    if (loc && !/utf-?8/i.test(loc)) {
      tier = 'ascii';
    } else if ((platform === 'win32' && !e.WT_SESSION && !e.TERM_PROGRAM) || e.TERM === 'linux') {
      tier = 'blocks';
    }
  }

  const ciVal = String(e.CI ?? '').trim().toLowerCase();
  const isCI = ciVal !== '' && ciVal !== '0' && ciVal !== 'false';
  const reducedMotion = Boolean(
    noAnim ||
    /^off$/i.test(String(e.SPAR_ANIM || '')) ||
    e.TERM === 'dumb' ||
    isCI
  );

  return {
    columns: Math.max(1, Number(columns) || 80),
    tier,
    color,
    theme,
    reducedMotion,
    isTTY: Boolean(isTTY),
  };
}

// Color helpers (no explicit white 97, no black, no SGR 2 dim)
function sgrCode(role, bold, caps) {
  if (!caps || caps.color === 'none') return '';
  const theme = caps.theme === 'light' ? 'light' : 'dark';
  const mode = caps.color === 'truecolor' ? 'truecolor' : '256';
  const colorCode = role ? (PALETTE[theme][mode][role] || PALETTE[theme][mode].court) : '';
  if (bold && colorCode) return `1;${colorCode}`;
  if (bold) return '1';
  return colorCode;
}

function paintRole(text, role, bold, caps) {
  if (!text || !caps || caps.color === 'none') return text;
  const code = sgrCode(role, bold, caps);
  return code ? `\x1b[${code}m${text}\x1b[0m` : text;
}

function renderCells(cells, caps) {
  if (!caps || caps.color === 'none') {
    let out = '';
    for (let i = 0; i < cells.length; i++) out += cells[i].ch;
    return out;
  }
  let out = '';
  let curCode = '';
  let buf = '';
  const flush = () => {
    if (!buf) return;
    out += curCode ? `\x1b[${curCode}m${buf}\x1b[0m` : buf;
    buf = '';
  };
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i];
    const code = cell.ch === ' ' ? '' : sgrCode(cell.role, cell.bold, caps);
    if (code !== curCode) {
      flush();
      curCode = code;
    }
    buf += cell.ch;
  }
  flush();
  return out;
}

// Braille helpers
function brailleChar(mask) {
  return mask === 0 ? ' ' : String.fromCharCode(0x2800 + mask);
}

function plotDot(masks, x, y, W) {
  const cell = x >> 1;
  if (cell < 0 || cell >= W || y < 0 || y > 3) return;
  masks[cell] |= BRAILLE_BITS[y][x & 1];
}

function plotBall2x2(masks, bx, by, W) {
  plotDot(masks, bx, by, W);
  plotDot(masks, bx + 1, by, W);
  plotDot(masks, bx, by + 1, W);
  plotDot(masks, bx + 1, by + 1, W);
}

// Paddle glyph helper
function paddleCell(side, phase, role, caps) {
  const isLeft = side === 'left';
  const tier = caps.tier || 'braille';
  if (tier === 'ascii') {
    return { ch: '|', role, bold: phase === 'hit' || phase === 'follow' };
  }
  if (phase === 'anticipation' || phase === 'sit') {
    return { ch: isLeft ? '▏' : '▕', role, bold: false };
  }
  if (phase === 'hit') {
    return { ch: '█', role, bold: false };
  }
  if (phase === 'follow') {
    return { ch: isLeft ? '▌' : '▐', role, bold: true };
  }
  if (phase === 'idle') {
    const thin = caps.color === 'none';
    return { ch: isLeft ? (thin ? '▏' : '▌') : (thin ? '▕' : '▐'), role: 'court', bold: false };
  }
  return { ch: isLeft ? '▌' : '▐', role, bold: false };
}

function netChar(tier, flash) {
  if (tier === 'ascii') return flash ? '|' : ':';
  return flash ? '│' : '┊';
}

function blocksBallChar(tick) {
  return Math.floor(tick / 3) % 2 === 0 ? '▄' : '▀';
}

function courtWidthFor(columns) {
  if (columns >= 80) return 24;
  if (columns >= 60) return 16;
  if (columns >= 40) return 10;
  return 0;
}

// Serve position at tick k in 0..39
function servePos(k, W, fromLeft) {
  const maxBx = 2 * W - 2;
  const bxLeft = k < 20
    ? Math.round(maxBx * drag(k / 20))
    : maxBx - Math.round(maxBx * drag((k - 20) / 20));
  const bx = fromLeft ? bxLeft : maxBx - bxLeft;
  const by = SERVE_Y[k % 12];
  return { bx, by };
}

// Return position at tick k in 0..17
function returnPos(k, W, fromLeft) {
  const netCell = Math.floor(W / 2);
  let bx;
  if (!fromLeft) {
    const minBx = (netCell + 1) * 2;
    const maxBx = 2 * W - 2;
    const span = Math.max(0, maxBx - minBx);
    bx = k < 9
      ? maxBx - Math.round(span * drag(k / 9))
      : minBx + Math.round(span * drag((k - 9) / 9));
  } else {
    const maxBx = Math.max(0, netCell * 2 - 2);
    bx = k < 9
      ? Math.round(maxBx * drag(k / 9))
      : maxBx - Math.round(maxBx * drag((k - 9) / 9));
  }
  return { bx, by: 1 };
}

function buildBallCourt({ W, pos, trailPositions, ballRole, activeRole, fromLeft, activePhase, netFlash, tier, tick, caps }) {
  const netCell = Math.floor(W / 2);
  const cells = [];

  // Left paddle
  cells.push(fromLeft
    ? paddleCell('left', activePhase, activeRole, caps)
    : paddleCell('left', 'idle', 'court', caps));

  if (tier === 'braille') {
    const ballMasks = new Array(W).fill(0);
    const trailMasks = new Array(W).fill(0);
    plotBall2x2(ballMasks, pos.bx, pos.by, W);
    for (const tp of trailPositions) {
      const cell = tp.bx >> 1;
      if (cell >= 0 && cell < W && ballMasks[cell] === 0 && cell !== netCell) {
        plotDot(trailMasks, tp.bx, tp.by, W);
      }
    }
    for (let i = 0; i < W; i++) {
      if (ballMasks[i]) {
        cells.push({ ch: brailleChar(ballMasks[i]), role: ballRole, bold: false });
      } else if (i === netCell) {
        cells.push({ ch: netChar(tier, netFlash), role: netFlash ? activeRole : 'court', bold: false });
      } else if (trailMasks[i]) {
        cells.push({ ch: brailleChar(trailMasks[i]), role: 'court', bold: false });
      } else {
        cells.push({ ch: ' ', role: null, bold: false });
      }
    }
  } else {
    const ballCell = clamp(pos.bx >> 1, 0, W - 1);
    const bCh = tier === 'ascii' ? 'o' : blocksBallChar(tick);
    for (let i = 0; i < W; i++) {
      if (i === ballCell) {
        cells.push({ ch: bCh, role: ballRole, bold: false });
      } else if (i === netCell) {
        cells.push({ ch: netChar(tier, netFlash), role: netFlash ? activeRole : 'court', bold: false });
      } else {
        cells.push({ ch: ' ', role: null, bold: false });
      }
    }
  }

  // Right paddle
  cells.push(!fromLeft
    ? paddleCell('right', activePhase, activeRole, caps)
    : paddleCell('right', 'idle', 'court', caps));

  return cells;
}

// 2.1 Serve
function renderServe(state, tMs, W, caps) {
  const fromLeft = state.fromLeft !== false;
  const activeRole = state.color || 'orange';
  const ballRole = state.ballColor || activeRole;
  const k = posMod(Math.floor(tMs / TICK_MS), 40);
  const pos = servePos(k, W, fromLeft);
  const trail = [
    servePos(posMod(k - 1, 40), W, fromLeft),
    servePos(posMod(k - 2, 40), W, fromLeft),
  ];
  let phase = 'rest';
  if (k === 38 || k === 39) phase = 'anticipation';
  else if (k === 0) phase = 'hit';
  else if (k === 1 || k === 2) phase = 'follow';

  return buildBallCourt({
    W, pos, trailPositions: trail, ballRole, activeRole, fromLeft,
    activePhase: phase, netFlash: false, tier: caps.tier, tick: k, caps,
  });
}

// 2.2 Return
function renderReturn(state, tMs, W, caps) {
  const fromLeft = state.fromLeft !== false;
  const activeRole = state.color || 'green';
  const ballRole = state.ballColor || activeRole;
  const k = posMod(Math.floor(tMs / TICK_MS), 18);
  const pos = returnPos(k, W, fromLeft);
  const trail = [
    returnPos(posMod(k - 1, 18), W, fromLeft),
    returnPos(posMod(k - 2, 18), W, fromLeft),
  ];
  let phase = 'rest';
  if (k === 17) phase = 'anticipation';
  else if (k === 0) phase = 'hit';
  else if (k === 1 || k === 2) phase = 'follow';

  return buildBallCourt({
    W, pos, trailPositions: trail, ballRole, activeRole, fromLeft,
    activePhase: phase, netFlash: k === 9, tier: caps.tier, tick: k, caps,
  });
}

// 2.3 Drill (tool use)
function renderDrill(state, tMs, W, caps) {
  const fromLeft = state.fromLeft !== false;
  const activeRole = state.color || 'orange';
  const dirIn = state.toolDir === 'in';
  const tick = posMod(Math.floor(tMs / TICK_MS), 8);
  const netCell = Math.floor(W / 2);
  const tier = caps.tier || 'braille';
  const cells = [];

  cells.push(fromLeft
    ? paddleCell('left', 'rest', activeRole, caps)
    : paddleCell('left', 'idle', 'court', caps));

  const ballCell = fromLeft ? 0 : W - 1;
  const masks = new Array(W).fill(0);

  if (fromLeft) {
    const maxX = netCell * 2 - 1;
    for (let x = 2; x <= maxX; x++) {
      const rem = dirIn ? posMod(x - 2 + tick, 8) : posMod(x - 2 - tick, 8);
      if (rem === 0) plotDot(masks, x, 3, W);
    }
  } else {
    const minX = (netCell + 1) * 2;
    const maxX = 2 * W - 3;
    for (let x = minX; x <= maxX; x++) {
      const d = maxX - x;
      const rem = dirIn ? posMod(d + tick, 8) : posMod(d - tick, 8);
      if (rem === 0) plotDot(masks, x, 3, W);
    }
  }

  for (let i = 0; i < W; i++) {
    if (i === ballCell) {
      const ch = tier === 'braille' ? '⣤' : tier === 'blocks' ? '▄' : 'o';
      cells.push({ ch, role: activeRole, bold: false });
    } else if (i === netCell) {
      cells.push({ ch: netChar(tier, false), role: 'court', bold: false });
    } else if (masks[i]) {
      const ch = tier === 'braille' ? brailleChar(masks[i]) : tier === 'blocks' ? '▁' : '.';
      cells.push({ ch, role: 'court', bold: false });
    } else {
      cells.push({ ch: ' ', role: null, bold: false });
    }
  }

  cells.push(!fromLeft
    ? paddleCell('right', 'rest', activeRole, caps)
    : paddleCell('right', 'idle', 'court', caps));

  return cells;
}

// 2.4 Timeout (rate limit)
function timeoutNow(state, tMs) {
  if (typeof state.t0 === 'number') return state.t0 + (state.modeStartMs ?? 0) + tMs;
  if (typeof state.limitStartedAt === 'number') return state.limitStartedAt + tMs;
  return tMs;
}

function timeoutRatio(state, tMs) {
  if (typeof state.limitRatio === 'number' && Number.isFinite(state.limitRatio)) {
    return clamp(state.limitRatio, 0, 1);
  }
  if (typeof state.limitDurationMs === 'number' && state.limitDurationMs > 0) {
    const rem = Math.max(0, state.limitDurationMs - tMs);
    return clamp(rem / state.limitDurationMs, 0, 1);
  }
  if (typeof state.resumeAt === 'number' && typeof state.limitStartedAt === 'number') {
    const total = state.resumeAt - state.limitStartedAt;
    if (total > 0) {
      const now = timeoutNow(state, tMs);
      return clamp((state.resumeAt - now) / total, 0, 1);
    }
  }
  return null;
}

function timeoutRemainingSec(state, tMs) {
  if (typeof state.limitRemainingSec === 'number' && Number.isFinite(state.limitRemainingSec)) {
    return Math.max(0, Math.ceil(state.limitRemainingSec));
  }
  if (typeof state.limitDurationMs === 'number' && state.limitDurationMs > 0) {
    return Math.max(0, Math.ceil((state.limitDurationMs - tMs) / 1000));
  }
  if (typeof state.resumeAt === 'number') {
    const now = timeoutNow(state, tMs);
    return Math.max(0, Math.ceil((state.resumeAt - now) / 1000));
  }
  return null;
}

function renderTimeout(state, tMs, W, caps) {
  const fromLeft = state.fromLeft !== false;
  const activeRole = state.color || 'orange';
  const netCell = Math.floor(W / 2);
  const tier = caps.tier || 'braille';
  const r = timeoutRatio(state, tMs);
  const breath = Math.floor(tMs / 1000) % 2 === 0;
  const ballCh = tier === 'braille' ? (breath ? '⣤' : '⣶') : tier === 'blocks' ? '▄' : 'o';
  const floorCh = tier === 'braille' ? '⣀' : tier === 'blocks' ? '▁' : '_';

  let ballCell;
  if (r === null) {
    ballCell = fromLeft ? Math.max(0, netCell - 1) : Math.min(W - 1, netCell + 1);
  } else {
    const dist = Math.floor(r * (W - 1));
    ballCell = fromLeft ? clamp(dist, 0, W - 1) : clamp(W - 1 - dist, 0, W - 1);
  }

  const cells = [];
  // Keep idle paddle full-width ('rest') so active thin ('sit') paddle stays readable under NO_COLOR.
  cells.push(fromLeft
    ? paddleCell('left', 'sit', activeRole, caps)
    : paddleCell('left', 'rest', 'court', caps));

  for (let i = 0; i < W; i++) {
    if (i === ballCell) {
      cells.push({ ch: ballCh, role: activeRole, bold: false });
    } else if (i === netCell) {
      cells.push({ ch: netChar(tier, false), role: 'court', bold: false });
    } else if (r !== null && (fromLeft ? i < ballCell : i > ballCell)) {
      cells.push({ ch: floorCh, role: 'court', bold: false });
    } else {
      cells.push({ ch: ' ', role: null, bold: false });
    }
  }

  cells.push(!fromLeft
    ? paddleCell('right', 'sit', activeRole, caps)
    : paddleCell('right', 'rest', 'court', caps));

  return cells;
}

// 2.5 Develop (image generation)
function renderDevelop(state, tMs, W, caps) {
  const fromLeft = state.fromLeft !== false;
  const activeRole = state.color || 'green';
  const tier = caps.tier || 'braille';
  const glyphs = DEVELOP_GLYPHS[tier] || DEVELOP_GLYPHS.braille;
  const headGlyph = glyphs[3];
  const tick = posMod(Math.floor(tMs / TICK_MS), 104); // 4 * 24 + 8 = 104 ticks = 8320 ms
  const cells = [];

  cells.push(fromLeft
    ? paddleCell('left', 'rest', activeRole, caps)
    : paddleCell('left', 'idle', 'court', caps));

  if (tick >= 96) {
    for (let i = 0; i < W; i++) {
      cells.push({ ch: headGlyph, role: activeRole, bold: false });
    }
  } else {
    const pass = Math.floor(tick / 24); // 0..3
    const passTick = tick % 24;
    const head = Math.min(W - 1, Math.floor((passTick * W) / 24));
    const curGlyph = glyphs[pass];
    const prevGlyph = pass > 0 ? glyphs[pass - 1] : ' ';
    for (let i = 0; i < W; i++) {
      if (i === head) {
        cells.push({ ch: headGlyph, role: activeRole, bold: false });
      } else if (i < head) {
        cells.push({ ch: curGlyph, role: 'court', bold: false });
      } else if (prevGlyph !== ' ') {
        cells.push({ ch: prevGlyph, role: 'court', bold: false });
      } else {
        cells.push({ ch: ' ', role: null, bold: false });
      }
    }
  }

  cells.push(!fromLeft
    ? paddleCell('right', 'rest', activeRole, caps)
    : paddleCell('right', 'idle', 'court', caps));

  return cells;
}

// 2.6 Doubles (plan or orchestration, 3 to 6 players)
function doublesCycleMs(players) {
  const busyCount = (players || []).filter(p => p.state === 'busy').length;
  if (busyCount >= 2) return busyCount * 960;
  if (busyCount === 1) return 960;
  return 640;
}

function renderDoubles(state, tMs, W, caps) {
  const S = W + 2; // 26 cells at W=24
  const tier = caps.tier || 'braille';
  const rawPlayers = Array.isArray(state.players) && state.players.length
    ? state.players.slice(0, 6)
    : [
      { id: state.id || 'claude', name: state.name || 'Claude', color: state.color || 'orange', state: 'busy' },
      { id: 'codex', name: 'ChatGPT', color: 'green', state: 'idle' },
      { id: 'gemini', name: 'Gemini', color: 'blue', state: 'idle' },
    ];
  const N = rawPlayers.length;
  const cols = N === 1
    ? [0]
    : rawPlayers.map((_, i) => Math.round((i * (S - 1)) / (N - 1)));
  const paddleSet = new Set(cols);

  const busyIndices = [];
  for (let i = 0; i < N; i++) if (rawPlayers[i].state === 'busy') busyIndices.push(i);

  const tick = Math.floor(tMs / TICK_MS);
  const cells = Array.from({ length: S }, () => ({ ch: ' ', role: null, bold: false }));
  let receivingIdx = -1;
  let ballBx = null;
  let ballBy = 1;
  let ballRole = state.color || 'court';

  if (busyIndices.length >= 2) {
    const legTicks = 12; // 8 travel (640 ms) + 4 hold (320 ms)
    const totalTicks = busyIndices.length * legTicks;
    const cycTick = posMod(tick, totalTicks);
    const leg = Math.floor(cycTick / legTicks);
    const legTick = cycTick % legTicks;
    const fromIdx = busyIndices[leg];
    const toIdx = busyIndices[(leg + 1) % busyIndices.length];
    const colA = cols[fromIdx];
    const colB = cols[toIdx];
    const startCell = colA < colB ? Math.min(S - 2, colA + 1) : Math.max(1, colA - 1);
    const endCell = colA < colB ? Math.max(1, colB - 1) : Math.min(S - 2, colB + 1);
    const startBx = startCell * 2;
    const endBx = endCell * 2;
    if (legTick < 8) {
      const u = legTick / 8;
      ballBx = startBx + Math.round((endBx - startBx) * easeInOutCubic(u));
      ballRole = rawPlayers[fromIdx].color || 'orange';
    } else {
      ballBx = endBx;
      ballRole = rawPlayers[toIdx].color || 'orange';
      if (legTick === 8) receivingIdx = toIdx;
    }
  } else if (busyIndices.length === 1) {
    const idx = busyIndices[0];
    const col = cols[idx];
    const cycTick = posMod(tick, 12); // 960 ms cycle: 6 out, 6 back
    const goLeft = col > S / 2;
    const nearCell = goLeft ? Math.max(1, col - 1) : Math.min(S - 2, col + 1);
    const farCell = goLeft ? Math.max(1, nearCell - 3) : Math.min(S - 2, nearCell + 3);
    const startBx = nearCell * 2;
    const farBx = farCell * 2;
    const u = cycTick < 6 ? cycTick / 6 : (12 - cycTick) / 6;
    ballBx = startBx + Math.round((farBx - startBx) * easeInOutCubic(u));
    ballRole = rawPlayers[idx].color || 'orange';
  } else {
    // Orchestrator thinking: bob at center
    let center = Math.floor(S / 2);
    if (paddleSet.has(center)) {
      if (center + 1 < S - 1 && !paddleSet.has(center + 1)) center += 1;
      else if (center - 1 > 0 && !paddleSet.has(center - 1)) center -= 1;
    }
    ballBx = center * 2;
    ballBy = [0, 1, 2, 1][posMod(Math.floor(tick / 2), 4)];
    ballRole = state.color || 'court';
  }

  // Draw ball first; paddles always win over the ball
  if (ballBx !== null) {
    if (tier === 'braille') {
      const masks = new Array(S).fill(0);
      plotBall2x2(masks, ballBx, ballBy, S);
      for (let i = 0; i < S; i++) {
        if (masks[i]) cells[i] = { ch: brailleChar(masks[i]), role: ballRole, bold: false };
      }
    } else {
      const cell = clamp(ballBx >> 1, 0, S - 1);
      cells[cell] = { ch: tier === 'ascii' ? 'o' : '▄', role: ballRole, bold: false };
    }
  }

  // Draw paddles on top
  for (let i = 0; i < N; i++) {
    const col = cols[i];
    const p = rawPlayers[i];
    const busy = p.state === 'busy';
    const role = busy ? (p.color || 'orange') : 'court';
    const receiving = i === receivingIdx;
    if (i === 0) {
      cells[col] = paddleCell('left', busy ? 'rest' : 'idle', role, caps);
    } else if (i === N - 1 && N > 1) {
      cells[col] = paddleCell('right', busy ? 'rest' : 'idle', role, caps);
    } else {
      const ch = tier === 'ascii' ? '|' : (receiving ? '┃' : '│');
      cells[col] = { ch, role, bold: receiving && tier === 'ascii' };
    }
  }
  if (N === 1) {
    cells[S - 1] = paddleCell('right', 'idle', 'court', caps);
  }

  return cells;
}

// 2.7 Point and Game flourishes
function placeScore(cells, netCell, leftScore, rightScore, scorerSide, tier, caps) {
  const ls = String(leftScore ?? 0);
  const rs = String(rightScore ?? 0);
  const W = cells.length - 2; // inner court indices 1..W, net at netCell + 1
  const netIdx = netCell + 1;
  cells[netIdx] = { ch: netChar(tier, false), role: 'court', bold: false };

  const leftStart = netIdx - 1 - ls.length;
  for (let i = 0; i < ls.length; i++) {
    const idx = leftStart + i;
    if (idx >= 1 && idx < netIdx) {
      const isScorer = scorerSide === 'left';
      cells[idx] = { ch: ls[i], role: isScorer ? 'accent' : 'court', bold: isScorer };
    }
  }
  const rightStart = netIdx + 2;
  for (let i = 0; i < rs.length; i++) {
    const idx = rightStart + i;
    if (idx > netIdx && idx <= W) {
      const isScorer = scorerSide === 'right';
      cells[idx] = { ch: rs[i], role: isScorer ? 'accent' : 'court', bold: isScorer };
    }
  }
}

function renderPoint(state, tMs, W, caps) {
  const scorerSide = state.scorerSide || (state.fromLeft === false ? 'right' : 'left');
  const rightScored = scorerSide === 'right';
  const scorerRole = state.scorerColor || state.color || (rightScored ? 'green' : 'orange');
  const netCell = Math.floor(W / 2);
  const tier = caps.tier || 'braille';
  const ballCh = tier === 'braille' ? '⠶' : tier === 'blocks' ? '▄' : 'o';
  const streakCh = tier === 'braille' ? '⠒' : tier === 'blocks' ? '─' : '-';
  const streakLen = W >= 24 ? 4 : Math.max(1, Math.floor(W / 6));

  // Frames: P1 (0..79), P2 (80..159), P3 (160..239), P4 (240..319), P5 (320..559)
  const step = Math.min(4, Math.floor(tMs / TICK_MS));
  const cells = Array.from({ length: W + 2 }, () => ({ ch: ' ', role: null, bold: false }));
  cells[netCell + 1] = { ch: netChar(tier, false), role: 'court', bold: false };

  // Paddles
  if (rightScored) {
    const lPhase = step >= 3 ? 'sit' : 'idle';
    const rPhase = (step === 0 || step >= 3) ? 'hit' : step === 1 ? 'follow' : 'rest';
    cells[0] = paddleCell('left', lPhase, 'court', caps);
    cells[W + 1] = paddleCell('right', rPhase, scorerRole, caps);
  } else {
    const lPhase = (step === 0 || step >= 3) ? 'hit' : step === 1 ? 'follow' : 'rest';
    const rPhase = step >= 3 ? 'sit' : 'idle';
    cells[0] = paddleCell('left', lPhase, scorerRole, caps);
    cells[W + 1] = paddleCell('right', rPhase, 'court', caps);
  }

  const drawSmash = (ballCourtIdx, trailDir) => {
    const bIdx = clamp(ballCourtIdx, 0, W - 1);
    cells[bIdx + 1] = { ch: ballCh, role: scorerRole, bold: false };
    for (let s = 1; s <= streakLen; s++) {
      const idx = bIdx + trailDir * s;
      if (idx >= 0 && idx < W && idx !== netCell) {
        cells[idx + 1] = { ch: streakCh, role: scorerRole, bold: false };
      }
    }
  };

  if (step === 0) {
    // P1: ball at scorer's paddle
    const b = rightScored ? W - 1 : 0;
    cells[b + 1] = { ch: ballCh, role: scorerRole, bold: false };
  } else if (step === 1 || step === 2) {
    // P2, P3: smash crossing the court (0.42 of court width per tick)
    const travel = Math.floor(step * 0.42 * (W - 1));
    const b = rightScored ? W - 1 - travel : travel;
    drawSmash(b, rightScored ? 1 : -1);
  } else if (step === 4) {
    // P5: score display
    const pts = state.pts || { left: 0, right: 0 };
    placeScore(cells, netCell, pts.left, pts.right, scorerSide, tier, caps);
  }

  return cells;
}

function renderGame(state, tMs, W, caps) {
  // Reviewer let the ball through; winner is the other side (author)
  const winnerSide = state.scorerSide || (state.fromLeft === false ? 'right' : 'left');
  const reviewerOnRight = winnerSide === 'left';
  const ballRole = state.scorerColor || state.color || (winnerSide === 'left' ? 'orange' : 'green');
  const netCell = Math.floor(W / 2);
  const tier = caps.tier || 'braille';

  // Frames: G1 (0..79), G2 (80..159), G3 (160..239), G4 (240..479)
  const step = Math.min(3, Math.floor(tMs / TICK_MS));
  const cells = Array.from({ length: W + 2 }, () => ({ ch: ' ', role: null, bold: false }));
  cells[netCell + 1] = { ch: netChar(tier, false), role: 'court', bold: false };

  if (step === 3) {
    const leftColor = state.leftColor || (winnerSide === 'left' ? ballRole : 'court');
    const rightColor = state.rightColor || (winnerSide === 'right' ? ballRole : 'court');
    cells[0] = paddleCell('left', 'hit', leftColor, caps);
    cells[W + 1] = paddleCell('right', 'hit', rightColor, caps);
    const pts = state.pts || { left: 0, right: 0 };
    placeScore(cells, netCell, pts.left, pts.right, winnerSide, tier, caps);
    return cells;
  }

  cells[0] = paddleCell('left', winnerSide === 'left' ? 'rest' : 'idle', winnerSide === 'left' ? ballRole : 'court', caps);
  cells[W + 1] = paddleCell('right', winnerSide === 'right' ? 'rest' : 'idle', winnerSide === 'right' ? ballRole : 'court', caps);

  // Roll from reviewer's edge to rest beside the net with friction deceleration
  const startCell = reviewerOnRight ? W - 1 : 0;
  const endCell = reviewerOnRight ? Math.min(W - 1, netCell + 1) : Math.max(0, netCell - 1);
  const cell = Math.round(startCell + (endCell - startCell) * drag(step / 2));
  const ballCh = tier === 'braille'
    ? (step === 0 ? '⠶' : '⣤')
    : tier === 'blocks' ? '▄' : 'o';
  cells[clamp(cell, 0, W - 1) + 1] = { ch: ballCh, role: ballRole, bold: false };
  return cells;
}

// Reduced-motion static court
function renderReduced(state, W, caps) {
  const mode = state.mode || 'serve';
  const tier = caps.tier || 'braille';
  if (mode === 'plan') {
    // Static doubles strip: ball parked beside first busy player or center
    return renderDoubles(state, 0, W, caps);
  }
  const fromLeft = state.fromLeft !== false;
  const activeRole = state.color || 'orange';
  const ballRole = state.ballColor || activeRole;
  const netCell = Math.floor(W / 2);
  const ballCell = fromLeft ? 0 : W - 1;
  const cells = [];

  const idlePhase = mode === 'limit' ? 'rest' : 'idle';
  cells.push(fromLeft
    ? paddleCell('left', mode === 'limit' ? 'sit' : 'rest', activeRole, caps)
    : paddleCell('left', idlePhase, 'court', caps));

  for (let i = 0; i < W; i++) {
    if (i === ballCell) {
      const ch = tier === 'braille' ? '⠶' : tier === 'blocks' ? '▄' : 'o';
      cells.push({ ch, role: ballRole, bold: false });
    } else if (i === netCell) {
      cells.push({ ch: netChar(tier, false), role: 'court', bold: false });
    } else {
      cells.push({ ch: ' ', role: null, bold: false });
    }
  }

  cells.push(!fromLeft
    ? paddleCell('right', mode === 'limit' ? 'sit' : 'rest', activeRole, caps)
    : paddleCell('right', idlePhase, 'court', caps));

  return cells;
}

// Pure court-only rendering (without leading indent or right-side text), useful for snapshots & tests.
function courtFrame(state, tMs, caps = {}) {
  const c = {
    columns: 80,
    tier: 'braille',
    color: 'none',
    theme: 'dark',
    reducedMotion: false,
    ...caps,
  };
  const W = typeof caps.courtWidth === 'number' ? caps.courtWidth : courtWidthFor(c.columns);
  if (W <= 0) return '';
  const t = Math.max(0, Number(tMs) || 0);
  const mode = state.mode || 'serve';
  let cells;
  if (c.reducedMotion) {
    cells = renderReduced(state, W, c);
  } else if (mode === 'return') {
    cells = renderReturn(state, t, W, c);
  } else if (mode === 'tool') {
    cells = renderDrill(state, t, W, c);
  } else if (mode === 'limit') {
    cells = renderTimeout(state, t, W, c);
  } else if (mode === 'image') {
    cells = renderDevelop(state, t, W, c);
  } else if (mode === 'plan') {
    cells = renderDoubles(state, t, W, c);
  } else if (mode === 'point') {
    cells = renderPoint(state, t, W, c);
  } else if (mode === 'game') {
    cells = renderGame(state, t, W, c);
  } else {
    cells = renderServe(state, t, W, c);
  }
  return renderCells(cells, c);
}

// Timer formatting: right-aligned in 5 columns ("  41s", " 1m05")
function formatTimer(ms) {
  const secs = Math.max(0, Math.floor(ms / 1000));
  if (secs < 60) return `${secs}s`.padStart(5);
  if (secs < 3600) {
    const m = Math.floor(secs / 60);
    const s = String(secs % 60).padStart(2, '0');
    return `${m}m${s}`.padStart(5);
  }
  const h = Math.floor(secs / 3600);
  const m = String(Math.floor((secs % 3600) / 60)).padStart(2, '0');
  return `${h}h${m}`.padStart(5);
}

function formatCompactTimer(ms) {
  return formatTimer(ms).trim();
}

function formatCountdown(secs) {
  const s = Math.max(0, Math.floor(secs));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return `${m}m ${String(rem).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${String(m % 60).padStart(2, '0')}m`;
}

function planStatusText(state, sep, step) {
  const players = Array.isArray(state.players) ? state.players : [];
  const busy = players.filter(p => p.state === 'busy').length;
  const total = players.length;
  const prefix = total ? `plan${sep}${busy} of ${total} working` : 'plan';
  return step ? `${prefix}${sep}${step}` : prefix;
}

// Pure full-line frame renderer: (state, elapsedMs, caps) -> string (no \r, no \n, width <= columns - 1)
function frame(state, tMs, caps = {}) {
  const c = {
    columns: 80,
    tier: 'braille',
    color: 'none',
    theme: 'dark',
    reducedMotion: false,
    ...caps,
  };
  const columns = Math.max(1, Number(c.columns) || 80);
  const maxWidth = Math.min(110, Math.max(0, columns - 1));
  if (maxWidth === 0) return '';

  const t = Math.max(0, Number(tMs) || 0);
  const timerMs = typeof state.timerMs === 'number' ? Math.max(0, state.timerMs) : t;
  const modeT = typeof state.modeStartMs === 'number' ? Math.max(0, t - state.modeStartMs) : t;
  const mode = state.mode || 'serve';
  const hideTimer = mode === 'point' || mode === 'game';
  const ascii = c.tier === 'ascii';
  const sep = ascii ? ' - ' : ' · ';
  const ellipsis = ascii ? '...' : '…';
  const nameRaw = cachedSanitize(state.name || (mode === 'plan' ? 'plan' : ''), ascii);
  const role = state.color || 'orange';
  const rawStepText = typeof state.writingWords === 'number'
    ? `Writing${sep}${state.writingWords} words`
    : (state.step || '');
  const step = cachedSanitize(rawStepText, ascii);
  const stepRaw = mode === 'plan' ? planStatusText(state, sep, step) : step;
  const isNewStep = Boolean(
    !c.reducedMotion &&
    c.color !== 'none' &&
    typeof state.stepChangedAt === 'number' &&
    t >= state.stepChangedAt &&
    t - state.stepChangedAt < STEP_BOLD_MS
  );

  // A complete progress line already includes the player and elapsed time.
  if (state.fullStep && stepRaw) {
    const width = courtWidthFor(columns);
    const prefix = columns >= 40 && width + 6 + cachedWidth(stepRaw) <= maxWidth
      ? `  ${courtFrame(state, modeT, { ...c, courtWidth: width })}  ` : '';
    return prefix + paintRole(cachedTruncate(stepRaw, maxWidth, ellipsis), role, isNewStep, c);
  }

  // Under 20 columns: "Claude 41s"
  if (columns < 20) {
    if (hideTimer) {
      const text = stepRaw || nameRaw || 'spar';
      return paintRole(cachedTruncate(text, maxWidth, ellipsis), role, false, c);
    }
    const compact = mode === 'limit' ? 'limit' : formatCompactTimer(timerMs);
    const label = nameRaw || 'spar';
    const full = `${label} ${compact}`;
    if (cachedWidth(full) <= maxWidth) {
      const styledLabel = paintRole(label, role, false, c);
      const styledRight = mode === 'limit' ? paintRole(compact, 'accent', false, c) : paintRole(compact, 'court', false, c);
      return `${styledLabel} ${styledRight}`;
    }
    const rightW = cachedWidth(compact);
    if (rightW + 2 <= maxWidth) {
      const cutName = cachedTruncate(label, maxWidth - rightW - 1, ellipsis);
      const styledLabel = paintRole(cutName, role, false, c);
      const styledRight = mode === 'limit' ? paintRole(compact, 'accent', false, c) : paintRole(compact, 'court', false, c);
      return `${styledLabel} ${styledRight}`;
    }
    return paintRole(cachedTruncate(full, maxWidth, ellipsis), role, false, c);
  }

  // 20 to 39 columns: "● Claude  41s  step…" (no court)
  if (columns < 40) {
    const dot = c.tier === 'ascii' ? 'o' : '●';
    const compact = formatCompactTimer(timerMs);
    const parts = [];
    let used = 0;

    // Dot + space (width 2)
    parts.push(paintRole(dot, role, false, c) + ' ');
    used += 2;

    if (mode === 'limit') {
      const remSec = timeoutRemainingSec(state, modeT);
      const limitWord = 'limit';
      const suffix = remSec != null ? `${sep}${formatCountdown(remSec)}` : '';
      const fixedW = 2 + cachedWidth(limitWord); // "  limit"
      const nameBudget = Math.max(1, maxWidth - used - fixedW);
      const cutName = cachedTruncate(nameRaw, nameBudget, ellipsis);
      parts.push(paintRole(cutName, role, false, c));
      used += cachedWidth(cutName);
      if (used + 2 + cachedWidth(limitWord) <= maxWidth) {
        parts.push('  ' + paintRole(limitWord, 'accent', false, c));
        used += 2 + cachedWidth(limitWord);
        if (suffix && maxWidth - used >= 2) {
          parts.push(paintRole(cachedTruncate(suffix, maxWidth - used, ellipsis), 'court', false, c));
        }
      }
      return parts.join('');
    }

    if (hideTimer) {
      const nameBudget = Math.max(1, maxWidth - used);
      const cutName = cachedTruncate(nameRaw, nameBudget, ellipsis);
      parts.push(paintRole(cutName, role, false, c));
      used += cachedWidth(cutName);
      if (stepRaw && maxWidth - used >= 3) {
        const cutStep = cachedTruncate(stepRaw, maxWidth - used - 2, ellipsis);
        if (cutStep) {
          parts.push('  ' + (isNewStep ? paintRole(cutStep, null, true, c) : cutStep));
        }
      }
      return parts.join('');
    }

    const timerBlockW = 2 + cachedWidth(compact);
    const nameBudget = Math.max(1, maxWidth - used - timerBlockW);
    const cutName = cachedTruncate(nameRaw, nameBudget, ellipsis);
    parts.push(paintRole(cutName, role, false, c));
    used += cachedWidth(cutName);

    if (used + timerBlockW <= maxWidth) {
      parts.push('  ' + paintRole(compact, 'court', false, c));
      used += timerBlockW;
    }

    if (stepRaw && maxWidth - used >= 3) {
      const stepBudget = maxWidth - used - 2;
      const cutStep = cachedTruncate(stepRaw, stepBudget, ellipsis);
      if (cutStep) {
        parts.push('  ' + (isNewStep ? paintRole(cutStep, null, true, c) : cutStep));
      }
    }
    return parts.join('');
  }

  // 40+ columns: "  <court>  <name>  <timer>  <step>"
  const W = courtWidthFor(columns);
  const court = courtFrame(state, modeT, { ...c, courtWidth: W });
  const courtVisW = W + 2;
  let line = `  ${court}`;
  let used = 2 + courtVisW;

  if (mode === 'limit') {
    const remSec = timeoutRemainingSec(state, modeT);
    const tailText = remSec != null
      ? `${sep}resumes in ${formatCountdown(remSec)}`
      : (stepRaw ? `${sep}${stepRaw}` : `${sep}waiting`);
    const limitWord = 'limit';
    const minRight = 2 + cachedWidth(limitWord); // "  limit"
    const nameBudget = Math.max(0, maxWidth - used - 2 - minRight);
    if (nameBudget >= 1 && nameRaw) {
      const cutName = cachedTruncate(nameRaw, nameBudget, ellipsis);
      line += '  ' + paintRole(cutName, role, false, c);
      used += 2 + cachedWidth(cutName);
    }
    if (used + minRight <= maxWidth) {
      line += '  ' + paintRole(limitWord, 'accent', false, c);
      used += minRight;
    }
    const remBudget = maxWidth - used;
    if (remBudget >= 2) {
      const cutTail = cachedTruncate(tailText, remBudget, ellipsis);
      if (cutTail) line += cutTail;
    }
    return line;
  }

  if (mode === 'plan') {
    const timerStr = formatTimer(timerMs);
    if (used + 2 + 5 <= maxWidth) {
      line += '  ' + paintRole(timerStr, 'court', false, c);
      used += 7;
    }
    const stepBudget = maxWidth - used - 2;
    if (stepRaw && stepBudget >= 1) {
      const cutStep = cachedTruncate(stepRaw, stepBudget, ellipsis);
      if (cutStep) line += '  ' + (isNewStep ? paintRole(cutStep, null, true, c) : cutStep);
    }
    return line;
  }

  // Standard layout (serve, return, tool, image, point, game)
  if (hideTimer) {
    if (nameRaw && maxWidth - used >= 3) {
      const cutName = cachedTruncate(nameRaw, Math.max(1, maxWidth - used - 2), ellipsis);
      line += '  ' + paintRole(cutName, role, false, c);
      used += 2 + cachedWidth(cutName);
    }
  } else {
    const timerStr = formatTimer(timerMs); // width 5
    const timerW = 5;
    const needForTimer = 2 + timerW;

    if (nameRaw && maxWidth - used >= 3) {
      const maxNameBudget = maxWidth - used - 2 - (maxWidth - used >= needForTimer + 4 ? needForTimer : 0);
      const cutName = cachedTruncate(nameRaw, Math.max(1, maxNameBudget), ellipsis);
      line += '  ' + paintRole(cutName, role, false, c);
      used += 2 + cachedWidth(cutName);
    }

    if (used + needForTimer <= maxWidth) {
      line += '  ' + paintRole(timerStr, 'court', false, c);
      used += needForTimer;
    }
  }

  const stepBudget = maxWidth - used - 2;
  if (stepRaw && stepBudget >= 1) {
    const cutStep = cachedTruncate(stepRaw, stepBudget, ellipsis);
    if (cutStep) {
      line += '  ' + (isNewStep ? paintRole(cutStep, null, true, c) : cutStep);
    }
  }

  return line;
}

const words = s => (String(s).trim().match(/\S+/g) || []).length;
const cap = s => (s ? s.charAt(0).toUpperCase() + s.slice(1) : '');

// Driver factory: injectable clock, timers, stream, env, columns, platform, process
function createRally({
  now = () => Date.now(),
  setInterval: setInt = global.setInterval,
  clearInterval: clearInt = global.clearInterval,
  setTimeout: setTo = global.setTimeout,
  clearTimeout: clearTo = global.clearTimeout,
  out = process.stderr,
  env = process.env,
  columns,
  platform = process.platform,
  proc = process,
} = {}) {
  let active = null;
  const hangup = proc === process && process.platform !== 'win32' && require('./hangup');
  function onSignal(sig, cleanup) {
    if (hangup && sig === 'SIGHUP') hangup.closeTerminal();
    cleanup();
    if (proc !== process || process.listenerCount(sig)) return;
    if (hangup && sig === 'SIGHUP') return hangup.exit(129);
    try { process.kill(process.pid, sig); } catch { /* exiting */ }
  }

  const getCols = () => {
    if (typeof columns === 'function') return Math.max(1, Number(columns()) || 80);
    if (typeof out?.columns === 'number' && out.columns > 0) return out.columns;
    if (typeof columns === 'number' && columns > 0) return columns;
    return 80;
  };

  const getCaps = noAnim => detectCaps({
    env,
    isTTY: Boolean(out && out.isTTY),
    platform,
    columns: getCols(),
    noAnim,
  });

  function say(s = '') {
    if (active && out && out.isTTY) {
      out.write('\r\x1b[K');
      active.invalidate();
    }
    out.write(String(s) + '\n');
  }

  function rally(agent, fromLeft = true, opts = {}) {
    const isTTY = Boolean(out && out.isTTY);
    const name = agent?.name || 'Agent';
    if (!isTTY) {
      const ascii = getCaps(opts.noAnim).tier === 'ascii';
      const label = ascii ? cachedSanitize(name, true) : name;
      out.write(`  ${label} is thinking${ascii ? '...' : '…'}\n`);
      const noop = () => {};
      return Object.assign(noop, {
        step: noop,
        text: noop,
        mode: noop,
        players: noop,
        tick: noop,
      });
    }

    // Stop any previous active rally cleanly
    if (active) active.stop();

    const t0 = now();
    const initialMode = opts.mode || 'serve';
    const state = {
      id: agent?.id,
      name,
      color: agent?.color || 'orange',
      ballColor: opts.ballColor || agent?.color || 'orange',
      fromLeft: Boolean(fromLeft),
      mode: initialMode,
      modeStartMs: 0,
      step: opts.step !== undefined ? opts.step : 'Thinking',
      writingWords: null,
      stepChangedAt: null,
      toolDir: opts.toolDir || 'out',
      players: opts.players || null,
      resumeAt: opts.resumeAt ?? null,
      limitStartedAt: opts.limitStartedAt ?? (initialMode === 'limit' ? t0 : null),
      limitDurationMs: opts.limitDurationMs ?? null,
      limitRatio: opts.limitRatio ?? null,
      pts: opts.pts || null,
      scorerSide: opts.scorerSide || null,
      scorerColor: opts.scorerColor || null,
      t0,
    };

    let modeSince = t0;
    let pending = null;
    let lastFrame = null;
    let lastRenderedTick = -1;
    let timer = null;
    let stopped = false;
    let cursorHidden = false;
    let writingMode = false;

    const noAnim = Boolean(opts.noAnim);

    const hideCursor = () => {
      if (!cursorHidden) {
        out.write('\x1b[?25l');
        cursorHidden = true;
      }
    };

    const restoreCursor = () => {
      if (cursorHidden) {
        out.write('\r\x1b[K\x1b[?25h');
        cursorHidden = false;
      } else {
        out.write('\r\x1b[K');
      }
    };

    const intervalFor = (mode, caps) => {
      if (caps.reducedMotion) return REDUCED_TICK_MS;
      if (mode === 'limit') return LIMIT_TICK_MS;
      return TICK_MS;
    };

    const scheduleNext = (currentNow) => {
      if (stopped) return;
      if (timer) { clearTo(timer); timer = null; }
      const caps = getCaps(noAnim);
      const ms = intervalFor(state.mode, caps);
      const refElapsed = caps.reducedMotion
        ? Math.max(0, currentNow - t0)
        : Math.max(0, currentNow - (t0 + state.modeStartMs));
      const rem = refElapsed % ms;
      const delay = rem === 0 ? ms : ms - rem;
      timer = setTo(onTick, delay);
      if (timer && typeof timer.unref === 'function') timer.unref();
    };

    const applyMode = (kind, meta, currentNow) => {
      state.mode = kind;
      state.modeStartMs = Math.max(0, currentNow - t0);
      modeSince = currentNow;
      lastRenderedTick = -1;
      if (meta) {
        if (meta.dir) state.toolDir = meta.dir;
        if (meta.toolDir) state.toolDir = meta.toolDir;
        if (meta.ballColor !== undefined) state.ballColor = meta.ballColor;
        if (meta.players !== undefined) state.players = meta.players;
        if (meta.resumeAt !== undefined) state.resumeAt = meta.resumeAt;
        if (meta.limitDurationMs !== undefined) state.limitDurationMs = meta.limitDurationMs;
        if (meta.limitRatio !== undefined) state.limitRatio = meta.limitRatio;
        if (meta.pts !== undefined) state.pts = meta.pts;
        if (meta.scorerSide !== undefined) state.scorerSide = meta.scorerSide;
        if (meta.scorerColor !== undefined) state.scorerColor = meta.scorerColor;
      }
      if (kind === 'limit') {
        state.limitStartedAt = meta?.limitStartedAt ?? currentNow;
        if (!meta || meta.resumeAt === undefined) state.resumeAt = null;
        if (!meta || meta.limitDurationMs === undefined) state.limitDurationMs = null;
        if (!meta || meta.limitRatio === undefined) state.limitRatio = null;
      }
      scheduleNext(currentNow);
    };

    const crossedActiveContact = (currentNow) => {
      const modeElapsed = Math.max(0, currentNow - (t0 + state.modeStartMs));
      const tick = Math.floor(modeElapsed / TICK_MS);
      const period = state.mode === 'serve' ? 40 : state.mode === 'return' ? 18 : 0;
      if (!period) return true;
      if (posMod(tick, period) === 0) return true;
      if (lastRenderedTick >= 0 && tick > lastRenderedTick &&
          Math.floor(tick / period) > Math.floor(lastRenderedTick / period)) {
        return true;
      }
      return false;
    };

    const maybeCommitPending = (currentNow) => {
      if (!pending) return false;
      if (currentNow - modeSince < MIN_DWELL_MS) return false;
      if (currentNow - pending.requestedAt >= MAX_SWITCH_DELAY_MS || crossedActiveContact(currentNow)) {
        const next = pending;
        pending = null;
        applyMode(next.kind, next.meta, currentNow);
        return true;
      }
      return false;
    };

    const render = () => {
      if (stopped) return now();
      const currentNow = now();
      maybeCommitPending(currentNow);
      const caps = getCaps(noAnim);
      const elapsed = Math.max(0, currentNow - t0);
      const modeElapsed = Math.max(0, elapsed - state.modeStartMs);
      lastRenderedTick = Math.floor(modeElapsed / TICK_MS);
      const line = frame(state, elapsed, caps);
      if (line !== lastFrame) {
        lastFrame = line;
        out.write(`\r${line}\x1b[K`);
      }
      return currentNow;
    };

    function onTick() {
      timer = null;
      if (stopped) return;
      render();
      if (!stopped && !timer) scheduleNext(now());
    }

    const onResize = () => {
      lastFrame = null;
      render();
    };

    const onExit = () => {
      if (!stopped) stop();
    };

    const onUncaught = () => {
      if (!stopped) stop();
    };

    const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    const signalHandlers = SIGNALS.map(sig => [sig, () => onSignal(sig, stop)]);

    const stop = () => {
      if (stopped) return;
      stopped = true;
      if (timer) { clearTo(timer); timer = null; }
      if (out && typeof out.off === 'function') out.off('resize', onResize);
      else if (out && typeof out.removeListener === 'function') out.removeListener('resize', onResize);
      const off = proc && typeof proc.off === 'function' ? proc.off.bind(proc)
        : proc && typeof proc.removeListener === 'function' ? proc.removeListener.bind(proc)
        : null;
      if (off) {
        off('exit', onExit);
        off('uncaughtExceptionMonitor', onUncaught);
        for (const [sig, fn] of signalHandlers) off(sig, fn);
      }
      restoreCursor();
      if (active && active.stop === stop) active = null;
    };

    const controller = {
      stop,
      invalidate() { lastFrame = null; },
    };
    active = controller;

    if (out && typeof out.on === 'function') out.on('resize', onResize);
    if (proc && typeof proc.on === 'function') {
      proc.on('exit', onExit);
      proc.on('uncaughtExceptionMonitor', onUncaught);
      for (const [sig, fn] of signalHandlers) proc.on(sig, fn);
    }

    hideCursor();
    const initialNow = render();
    scheduleNext(initialNow);

    stop.step = (s, { full = false } = {}) => {
      if (stopped) return;
      state.fullStep = full;
      const next = full ? s : cap(String(s || ''));
      if (next && (next !== state.step || state.writingWords != null)) {
        state.writingWords = null;
        state.step = next;
        state.stepChangedAt = Math.max(0, now() - t0);
        writingMode = false;
      }
    };

    stop.text = live => {
      if (stopped) return;
      const n = words(live);
      if (!writingMode) {
        state.stepChangedAt = Math.max(0, now() - t0);
        writingMode = true;
      }
      state.writingWords = n;
      state.step = `Writing · ${n} words`;
    };

    stop.mode = (kind, meta) => {
      if (stopped || !kind) return;
      const currentNow = now();
      // Point and game flourishes take effect immediately
      if (kind === 'point' || kind === 'game') {
        pending = null;
        applyMode(kind, meta, currentNow);
        render();
        return;
      }
      if (kind === state.mode) {
        pending = null;
        if (meta) {
          if (meta.dir) state.toolDir = meta.dir;
          if (meta.toolDir) state.toolDir = meta.toolDir;
          if (meta.ballColor !== undefined) state.ballColor = meta.ballColor;
          if (meta.players !== undefined) state.players = meta.players;
          if (meta.resumeAt !== undefined) state.resumeAt = meta.resumeAt;
          if (meta.limitStartedAt !== undefined) state.limitStartedAt = meta.limitStartedAt;
          if (meta.limitDurationMs !== undefined) state.limitDurationMs = meta.limitDurationMs;
          if (meta.limitRatio !== undefined) state.limitRatio = meta.limitRatio;
        }
        return;
      }
      const requestedAt = pending && pending.kind === kind ? pending.requestedAt : currentNow;
      pending = { kind, meta, requestedAt };
      if (maybeCommitPending(currentNow)) render();
    };

    stop.players = list => {
      if (stopped) return;
      state.players = list;
    };

    stop.tick = render;

    return stop;
  }

  // Short 4- or 5-frame Point/Game flourish at 80 ms, final frame held 240 ms, then cleared.
  function flourish(kind, opts = {}) {
    const isTTY = Boolean(out && out.isTTY);
    if (!isTTY) return Promise.resolve();
    const caps = getCaps(Boolean(opts.noAnim));
    if (caps.reducedMotion) return Promise.resolve();
    if (active) active.stop();

    const isGame = kind === 'game';
    const frameTimes = isGame
      ? [0, 80, 160, 240]
      : [0, 80, 160, 240, 320];
    const totalMs = isGame ? 240 + FLOURISH_HOLD_MS : 320 + FLOURISH_HOLD_MS;

    const scorer = opts.scorer || {};
    const state = {
      mode: isGame ? 'game' : 'point',
      name: scorer.name || (opts.scorerSide === 'right' ? opts.right?.name : opts.left?.name) || '',
      color: scorer.color || (opts.scorerSide === 'right' ? opts.right?.color : opts.left?.color) || 'orange',
      scorerSide: opts.scorerSide || 'right',
      scorerColor: scorer.color || (opts.scorerSide === 'right' ? opts.right?.color : opts.left?.color) || 'orange',
      leftColor: opts.left?.color || 'orange',
      rightColor: opts.right?.color || 'green',
      pts: opts.pts || { left: 0, right: 0 },
      step: opts.step ?? (isGame ? 'Game' : (scorer.name ? `Point ${scorer.name}` : 'Point')),
    };

    return new Promise(resolve => {
      let done = false;
      const timers = [];
      let cursorHidden = false;
      const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
      const signalHandlers = SIGNALS.map(sig => [sig, () => onSignal(sig, cleanup)]);

      const cleanup = () => {
        if (done) return;
        done = true;
        for (const t of timers) clearTo(t);
        timers.length = 0;
        const off = proc && typeof proc.off === 'function' ? proc.off.bind(proc)
          : proc && typeof proc.removeListener === 'function' ? proc.removeListener.bind(proc)
          : null;
        if (off) {
          off('exit', cleanup);
          off('uncaughtExceptionMonitor', cleanup);
          for (const [sig, fn] of signalHandlers) off(sig, fn);
        }
        if (cursorHidden) {
          out.write('\r\x1b[K\x1b[?25h');
          cursorHidden = false;
        } else {
          out.write('\r\x1b[K');
        }
        resolve();
      };

      if (proc && typeof proc.on === 'function') {
        proc.on('exit', cleanup);
        proc.on('uncaughtExceptionMonitor', cleanup);
        for (const [sig, fn] of signalHandlers) proc.on(sig, fn);
      }

      out.write('\x1b[?25l');
      cursorHidden = true;

      let lastLine = null;
      const drawAt = tMs => {
        if (done) return;
        const c = getCaps(Boolean(opts.noAnim));
        const line = frame(state, tMs, c);
        if (line !== lastLine) {
          lastLine = line;
          out.write(`\r${line}\x1b[K`);
        }
      };

      drawAt(frameTimes[0]);
      for (let i = 1; i < frameTimes.length; i++) {
        const ft = frameTimes[i];
        timers.push(setTo(() => drawAt(ft), ft));
      }
      timers.push(setTo(cleanup, totalMs));
    });
  }

  return { rally, say, flourish, detectCaps: getCaps };
}

module.exports = {
  TICK_MS,
  LIMIT_TICK_MS,
  REDUCED_TICK_MS,
  MIN_DWELL_MS,
  MAX_SWITCH_DELAY_MS,
  STEP_BOLD_MS,
  FLOURISH_HOLD_MS,
  CYCLES,
  PALETTE,
  drag,
  easeInOutCubic,
  easeOutCubic,
  stripAnsi,
  sanitizeText,
  displayWidth,
  truncateWidth, wrapWidth,
  detectCaps,
  courtWidthFor,
  doublesCycleMs,
  courtFrame,
  frame,
  createRally,
};
