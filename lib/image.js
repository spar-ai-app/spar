'use strict';
const stopSwitch = require('./stop');

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { parseArgs, stripVTControlCharacters } = require('node:util');
const { recordBreach, checkRetryLimit } = require('./connector-recipes');
const { createUsage } = require('./usage');
const { validPlayer, player, playerIds, otherWorkingPlayers, playerUsageFallback, privateWindowsAcl } = require('./players');
const { IS_WIN, pinCli, cliLaunch, cliVersion, findRepoTop } = require('./run');
const { strength, usageFor, rankPlayers } = require('./plan');
const ledger = require('./hub/matches');

const MAX_BYTES = 50 * 1024 * 1024;
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const JPEG = Buffer.from('ffd8ff', 'hex');
const extensions = { png: 'png', jpg: 'jpg', jpeg: 'jpg', gif: 'gif', webp: 'webp' };

function format(bytes) {
  if (bytes.subarray(0, 8).equals(PNG)) return 'png';
  if (bytes.subarray(0, 3).equals(JPEG)) return 'jpg';
  if (['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) return 'gif';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp';
}

function dimensions(bytes, ext) {
  if (ext === 'png' && bytes.length >= 45 && bytes.readUInt32BE(8) === 13 && bytes.toString('ascii', 12, 16) === 'IHDR') {
    let data = false;
    for (let offset = 8; offset + 12 <= bytes.length;) {
      const length = bytes.readUInt32BE(offset);
      const type = bytes.toString('ascii', offset + 4, offset + 8);
      offset += length + 12;
      if (offset > bytes.length) break;
      if (type === 'IDAT' && length) data = true;
      if (type === 'IEND' && !length && data && offset === bytes.length) return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
    }
  }
  if (ext === 'jpg' && bytes.readUInt16BE(bytes.length - 2) === 0xffd9) {
    for (let offset = 2; offset + 9 < bytes.length && bytes[offset++] === 0xff;) {
      while (bytes[offset] === 0xff) offset++;
      const marker = bytes[offset++];
      if (offset + 7 >= bytes.length || marker === 0xda) break;
      const length = bytes.readUInt16BE(offset);
      if (length < 2 || offset + length > bytes.length) break;
      if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker) && length >= 8) {
        return [bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3)];
      }
      offset += length;
    }
  }
  if (ext === 'gif' && bytes.length >= 14 && bytes.at(-1) === 0x3b) return [bytes.readUInt16LE(6), bytes.readUInt16LE(8)];
  if (ext === 'webp' && bytes.length >= 25 && bytes.readUInt32LE(4) === bytes.length - 8) {
    const type = bytes.toString('ascii', 12, 16);
    const length = bytes.readUInt32LE(16);
    if (length + (length % 2) + 20 > bytes.length) return;
    if (type === 'VP8X' && length >= 10) return [1 + bytes.readUIntLE(24, 3), 1 + bytes.readUIntLE(27, 3)];
    if (type === 'VP8L' && length >= 5 && bytes[20] === 0x2f) {
      const packed = bytes.readUInt32LE(21);
      return [1 + (packed & 0x3fff), 1 + ((packed >>> 14) & 0x3fff)];
    }
    if (type === 'VP8 ' && length >= 10 && bytes.readUIntBE(23, 3) === 0x9d012a) {
      return [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff];
    }
  }
}

const imageError = (code, message) => Object.assign(new Error(message), { code });

function firstImage(dir, reply = '', descend = true) {
  const preferred = path.basename(reply.trim().replace(/^`|`$/g, ''));
  const files = [];
  const scan = (folder, descend) => {
    for (const name of fs.readdirSync(folder)) {
      const file = path.join(folder, name);
      // One bigint look: a number rounds neighbouring Windows file IDs into one, and a second look could
      // see another file.
      const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
      if (descend && stat?.isDirectory()) scan(file, false);
      else if (stat?.isFile() && stat.nlink === 1n) files.push({ file, name, stat });
    }
  };
  scan(dir, descend);
  files.sort((a, b) => Number(b.name === preferred) - Number(a.name === preferred) ||
    Number(b.stat.mtimeNs > a.stat.mtimeNs) - Number(a.stat.mtimeNs > b.stat.mtimeNs) || a.file.localeCompare(b.file));
  let failure;
  for (const { file, name, stat } of files) {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== stat.dev || opened.ino !== stat.ino) continue;
      const header = Buffer.alloc(12);
      const ext = format(header.subarray(0, fs.readSync(fd, header, 0, header.length, 0)));
      if (opened.size > MAX_BYTES) {
        if (ext || Object.hasOwn(extensions, path.extname(name).slice(1).toLowerCase())) {
          failure ??= imageError('IMAGE_TOO_LARGE', 'Generated image exceeds 50 MB.');
        }
        continue;
      }
      if (!ext) continue;
      const bytes = Buffer.alloc(Number(opened.size));
      const full = fs.readSync(fd, bytes, 0, bytes.length, 0) === bytes.length &&
        fs.fstatSync(fd, { bigint: true }).size === opened.size;
      const size = full && format(bytes) === ext && dimensions(bytes, ext);
      if (size?.[0] && size[1]) return { ext, bytes, file, mime: `image/${ext === 'jpg' ? 'jpeg' : ext}`, width: size[0], height: size[1] };
      failure ??= imageError('INVALID_IMAGE', 'Generated image is incomplete or malformed.');
    } finally {
      fs.closeSync(fd);
    }
  }
  if (failure) throw failure;
}

function saveImage(out, bytes, force) {
  const stage = fs.mkdtempSync(path.join(path.dirname(out), '.spar-image-'));
  try {
    if (IS_WIN) privateWindowsAcl(stage, true);
    const file = path.join(stage, 'image');
    fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
    if (force) fs.renameSync(file, out);
    else fs.linkSync(file, out);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

function uniquePath(dir, ext) {
  return path.join(dir, `spar-image-${Date.now()}-${randomUUID()}.${ext}`);
}

function defaultImageDir(repo) {
  const dir = repo || path.join(os.homedir(), '.spar', 'images');
  if (!repo) {
    const created = fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(dir).isDirectory() || !fs.lstatSync(path.dirname(dir)).isDirectory()) {
      throw new Error('The spar images folder must be a real directory.');
    }
    if (IS_WIN) privateWindowsAcl(dir, Boolean(created));
  }
  return dir;
}

function outputPath(out, ext) {
  const suffix = path.extname(out);
  if (extensions[suffix.slice(1).toLowerCase()] === ext) return out;
  return out.slice(0, out.length - suffix.length) + '.' + ext;
}

async function availablePlayers(ids, capability, { cwd, signal, usage, override }) {
  const available = [];
  const problems = [];
  for (const id of ids) {
    if (!validPlayer(id) || strength(id, capability) <= 0) {
      if (override) throw new Error(`${id} cannot generate images.`);
      continue;
    }
    let agent, executable;
    try {
      agent = player(id);
      executable = pinCli(agent.bin);
    } catch (error) {
      if (override && error.profileMessage) throw new Error(`${id} is unavailable. ${error.profileMessage}`);
      if (override) throw error;
      problems.push(`${id} is unavailable.`);
      continue;
    }
    const operation = capability === 'image.generate' ? agent.generateImage : agent.reviewImage;
    if (!operation) continue;
    if (!executable) { problems.push(`${id} is unavailable. Install it with ${agent.install}.`); continue; }
    const launch = cliLaunch(agent.bin);
    const version = cliVersion(agent.bin);
    if (capability === 'image.review') {
      let signIn;
      const signed = await agent.signedIn(false, cwd, undefined, method => { signIn = method; }, true, signal);
      signal?.throwIfAborted();
      if (signed !== true || signIn !== 'subscription') { problems.push(`${id} is not signed in with a subscription. Run ${agent.login}.`); continue; }
    }
    let fallback;
    try { fallback = await playerUsageFallback(agent, usage); } catch { /* usage unknown */ }
    const report = usageFor(usage, id, fallback);
    if (report.blocked) problems.push(report.blocked);
    available.push({ agent, launch, executable, version, usage: report, fallback });
  }
  return { available, problems };
}

// Refuse links at both generated_images and the thread boundary before reading or removing it.
function imageThreadExists(thread) {
  return thread && fs.lstatSync(path.dirname(thread), { throwIfNoEntry: false })?.isDirectory() &&
    fs.lstatSync(thread, { throwIfNoEntry: false })?.isDirectory();
}

async function generateImage({ prompt, player: override, out, force = false, signal, origin = 'cli', repo, chats = false, progress = () => {} }) {
  stopSwitch.check();
  const remote = origin === 'connector/remote';
  const options = { files: [], models: {}, efforts: {}, web: false, turns: 2 };
  const history = ledger.startMatch(options, prompt, false);
  history.kind = 'image';
  history.origin = origin;
  // Filed under Chats when the record is saved (lib/hub/matches.js), so Chats is not made up front.
  if (chats) history.file_under_chats = true;
  if (repo) history.git = { repo };
  history.outcome = { score: { left: 0, right: 0 }, completed_turns: 0, ended_reason: 'error' };
  history.exit_code = 1;
  let scratch;
  let keepScratch = false;
  const recordPlayer = (candidate, side) => {
    const { agent, executable, version, score } = candidate;
    const entry = ledger.matchPlayer({ ...options, [side]: agent.id }, side);
    Object.assign(entry, { side, cli_path: executable, cli_version: version, sign_in: 'subscription', selection_score: score,
      selection_reason: override && side === 'left' ? 'player override' : side === 'right' ? 'review capability, player preference and usage' : 'generation capability and usage' });
    if (agent.configDir) entry.config_dir = agent.configDir;
    return entry;
  };
  const turnFor = (side, text, existing) => {
    const started_at = new Date().toISOString();
    const attempt = { prompt: text, provider: {}, started_at, web: false, steps: [] };
    const turn = existing ?? { turn: side === 'left' ? 1 : 2, sequence: history.turns.length + 1, side, mode: side === 'left' ? 'image' : 'image-review',
      started_at, attempts: [attempt], steps: [] };
    if (existing) turn.attempts.push(attempt);
    else history.turns.push(turn);
    return { turn, attempt, finish() {
      turn.ended_at = attempt.ended_at = new Date().toISOString();
      turn.duration_ms = Date.parse(turn.ended_at) - Date.parse(turn.started_at);
      attempt.duration_ms = Date.parse(turn.ended_at) - Date.parse(started_at);
    } };
  };
  const parent = signal;
  const controller = new AbortController();
  const cancel = () => controller.abort(parent.reason);
  if (parent?.aborted) cancel();
  else parent?.addEventListener('abort', cancel, { once: true });
  signal = controller.signal;
  const unwatch = stopSwitch.watch(error => controller.abort(error));
  try {
    signal.throwIfAborted();
    if (out) {
      out = path.resolve(out);
      const parent = path.dirname(out);
      try {
        if (!fs.statSync(parent).isDirectory()) throw new Error();
        fs.accessSync(parent, fs.constants.W_OK | fs.constants.X_OK);
      } catch {
        throw new Error(`Choose an existing, writable output folder. ${parent}`);
      }
      const existing = fs.lstatSync(out, { throwIfNoEntry: false });
      if (existing?.isDirectory()) throw new Error(`Output is a directory. ${out}`);
      if (existing && !force) throw new Error(`Output already exists. ${out}. Use --force to replace it.`);
    }
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-image-'));
    fs.chmodSync(scratch, 0o700);
    if (IS_WIN) privateWindowsAcl(scratch, true);
    const cwd = fs.realpathSync(scratch);
    const usage = createUsage();
    const context = { cwd, signal, usage, override };
    progress('Checking signed-in players.');
    const { available, problems } = await availablePlayers(override ? [override] : playerIds(), 'image.generate', context);
    const makers = rankPlayers('image.generate', available);
    if (!makers.length) throw new Error(problems.filter(Boolean).join(' ') || 'No signed-in player can generate images.');
    const request = 'Use the image generation tool to generate the image described below.\n\n' + prompt;
    let image, maker, lastError;
    for (const candidate of makers) {
      stopSwitch.check();
      const { agent, launch } = candidate;
      const entry = recordPlayer(candidate, 'left');
      history.players[0] = entry;
      const { attempt, finish } = turnFor('left', request);
      const attemptCwd = fs.mkdtempSync(path.join(cwd, 'maker-'));
      attempt.player = agent.id;
      progress(`${agent.id} is generating the image.`, { mode: 'image', agent });
      let thread;
      try {
        image = await agent.generateImage({
          cwd: attemptCwd, launch, version: candidate.version, prompt: request, usage, provenance: remote ? undefined : attempt.provider, signal,
          imageThread: folder => { thread = folder; },
          collect(result) {
            signal?.throwIfAborted();
            if (origin === 'cli') attempt.reply = result.rawText;
            attempt.session = result.session;
            const generated = imageThreadExists(thread) && firstImage(thread, result.text, false);
            if (!generated) throw result.limitError ?? new Error(`${agent.id} did not produce an image.`);
            return generated;
          }
        });
        const copy = path.join(attemptCwd, `image.${image.ext}`);
        saveImage(copy, image.bytes, false);
        image.file = copy;
        maker = candidate;
        break;
      } catch (error) {
        attempt.error = remote ? 'Image generation failed.' : error.message;
        if (['USAGE_LIMIT', 'RATE_LIMIT'].includes(error.code)) {
          attempt.limit = { code: error.code, player: error.playerId, reset_at: error.resetAt };
        } else if (error.code !== 'IMAGE_SIGN_IN') throw error;
        lastError = error;
      } finally {
        finish();
        ledger.attemptProvenance(attempt, entry);
      }
    }
    if (!maker) throw lastError;
    let destination;
    let notice;
    try {
      destination = out ? outputPath(out, image.ext) : uniquePath(defaultImageDir(repo), image.ext);
      saveImage(destination, image.bytes, force && destination === out);
      if (out && destination !== out) notice = 'The output extension was adjusted to match the image format.';
    } catch {
      try {
        destination = uniquePath(defaultImageDir(), image.ext);
        saveImage(destination, image.bytes, false);
      } catch {
        keepScratch = true;
        destination = image.file;
      }
      notice = 'The requested destination was unavailable. The image was saved at the path shown.';
    }
    history.artifact = { path: destination, format: image.ext, mime: image.mime, bytes: image.bytes.length,
      sha256: createHash('sha256').update(image.bytes).digest('hex'), width: image.width, height: image.height };
    history.outcome.completed_turns = 1;
    let review;
    if (origin === 'cli') {
      const reviewPrompt = 'Review the attached image against the request below. In two sentences, describe any visible mismatch or defect.\n\n' + prompt;
      try {
        signal?.throwIfAborted();
        const reviewers = await availablePlayers(playerIds(), 'image.review', { cwd, signal, usage });
        const capped = reviewers.available.map(({ agent }) => usage.weekly(agent.id)).filter(Boolean);
        if (capped.length) {
          const working = new Set([maker.agent.id, ...reviewers.available.filter(item => !item.usage.blocked)
            .map(item => item.agent.id), ...await otherWorkingPlayers()]);
          notice = [notice, ...capped, 'Available now: ' + [...working].join(', ') + '.'].filter(Boolean).join(' ');
        }
        const [reviewer] = rankPlayers('image.review', reviewers.available, maker.agent.id);
        if (reviewer) {
          const { agent, launch } = reviewer;
          history.players[1] = recordPlayer(reviewer, 'right');
          progress(`${agent.id} is reviewing the image.`, { mode: 'return', agent, ballAgent: maker.agent });
          const expires = Date.now() + 30 * 60 * 1000;
          let previous;
          for (let tries = 0; tries < 2; tries++) {
            stopSwitch.check();
            signal.throwIfAborted();
            const timeoutMs = expires - Date.now();
            if (timeoutMs <= 0) break;
            const { turn, attempt, finish } = turnFor('right', reviewPrompt, previous);
            try {
              const result = await agent.reviewImage({ ...image, prompt: reviewPrompt, cwd, launch, signal, usage,
                onPrompt: text => { attempt.prompt = text; }, timeoutMs, attachment: image.file, provenance: attempt.provider });
              attempt.reply = review = result.rawText;
              attempt.session = result.session;
              if (result.session) attempt.provider.session_id = result.session;
              history.outcome.completed_turns++;
              break;
            } catch (error) {
              attempt.error = error.message;
              if (!error.lockdown) break;
              const message = recordBreach(attempt, error);
              if (tries || signal.aborted || Date.now() >= expires) break;
              checkRetryLimit(agent, usage, error);
              progress(message, { retry: true });
              previous = turn;
            } finally {
              finish();
              ledger.attemptProvenance(attempt, history.players[1]);
            }
          }
        }
      } catch (error) {
        if (!signal?.aborted) history.review_error = error.message;
      }
    }
    stopSwitch.check();
    history.exit_code = signal?.aborted ? 130 : 0;
    history.outcome.ended_reason = signal?.aborted ? 'interrupted' : 'completed';
    let usageText;
    if (!signal?.aborted) {
      try { usageText = usage.describe(maker.agent.id, maker.fallback); } catch { /* keep the saved result */ }
    }
    return { bytes: image.bytes, mime: image.mime, path: destination, notice, review, player: maker.agent.id, matchId: history.id,
      usage: usageText, interrupted: Boolean(signal?.aborted) };
  } catch (error) {
    if (signal?.aborted) {
      history.exit_code = 130;
      history.outcome.ended_reason = 'interrupted';
    }
    if (signal.reason?.code === 'SPAR_STOPPED') error = signal.reason;
    history.outcome.error = remote ? 'Image generation failed.' : error.message;
    throw error;
  } finally {
    unwatch();
    parent?.removeEventListener('abort', cancel);
    if (signal.reason?.code === 'SPAR_STOPPED' || stopSwitch.state()) {
      history.outcome.ended_reason = 'stopped';
      history.outcome.stopped = true;
      history.exit_code = 1;
    }
    history.ended_at = new Date().toISOString();
    history.duration_ms = Date.parse(history.ended_at) - Date.parse(history.started_at);
    ledger.recordMatch(history);
    if (scratch && !keepScratch) fs.rmSync(scratch, { recursive: true, force: true });
  }
}

async function runImage(argv) {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: { out: { type: 'string' }, player: { type: 'string' }, force: { type: 'boolean' }, 'no-anim': { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
  });
  const help = 'Usage: spar image "<prompt>" [--out <file>] [--player <player>] [--force] [--no-anim]';
  if (values.help) { console.log(help); return 0; }
  if (positionals.length !== 1 || !positionals[0].trim() || values.out === '') throw new Error(help);
  const ui = require('./ui');
  let stopAnim = null;
  const stopStatus = () => { if (stopAnim) { stopAnim(); stopAnim = null; } };
  const progress = (message, info) => {
    if (info?.retry) { ui.say('  ' + message); return; }
    // Matches the original silent default for piped runs and non-animation progress steps.
    if (!ui.TTY || !info?.agent) return;
    if (info.mode === 'image') {
      stopStatus();
      stopAnim = ui.rally(info.agent, true, { mode: 'image', step: 'Generating image', noAnim: values['no-anim'] });
    } else if (info.mode === 'return') {
      stopStatus();
      stopAnim = ui.rally(info.agent, false, { mode: 'return', ballColor: info.ballAgent?.color, step: 'Reviewing image', noAnim: values['no-anim'] });
    }
  };
  const controller = new AbortController();
  const interrupt = () => { stopStatus(); controller.abort(new Error('Image generation interrupted.')); };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    const result = await generateImage({ ...values, prompt: positionals[0].trim(), signal: controller.signal, repo: findRepoTop(process.cwd()), progress });
    stopStatus();
    // A program that reads the path needs it exactly as it is.
    console.log(process.stdout.isTTY ? require('./clean').visible(result.path) : result.path);
    if (result.notice) console.error(ui.clean(result.notice));
    if (result.review) console.error(require('./pong-anim').truncateWidth(ui.clean(ledger.redactor()(stripVTControlCharacters(result.review)).replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ')).trim(), 500));
    if (result.usage) console.error(ui.clean(`${result.player} usage: ${result.usage}`));
    return result.interrupted ? 130 : 0;
  } catch (error) {
    stopStatus();
    if (!controller.signal.aborted) {
      error.message = ledger.redactor()(error.message);
      throw error;
    }
    console.error('Image generation interrupted.');
    return 130;
  } finally {
    stopStatus();
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
}

module.exports = { runImage, generateImage, firstImage, saveImage };
