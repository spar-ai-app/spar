'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { generateImage } = require('../image');
const { randomUUID } = require('node:crypto');
const { refuse } = require('./runs');

const name = 'generate_image';
const description = 'Generate an image using spar. Describe the image you want to see.';
const inputSchema = {
  type: 'object', properties: { prompt: { type: 'string', minLength: 1, maxLength: 4096 } },
  required: ['prompt'], additionalProperties: false,
};
const INLINE_LIMIT = 1024 * 1024;

async function preview({ bytes, mime }, signal, limit = INLINE_LIMIT) {
  if (bytes.length <= limit) return { bytes, mime };
  if (process.platform !== 'darwin' || signal?.aborted) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-preview-'));
  try {
    const source = path.join(dir, 'original');
    const target = path.join(dir, 'preview.jpg');
    fs.writeFileSync(source, bytes, { mode: 0o600 });
    for (const size of limit === INLINE_LIMIT ? ['768'] : ['512', '256', '128']) {
      await promisify(execFile)('/usr/bin/sips', ['-Z', size, '-s', 'format', 'jpeg', '-s', 'formatOptions', '65',
        source, '--out', target], { signal, timeout: 10_000 });
      if (fs.statSync(target).size <= limit) return { bytes: fs.readFileSync(target), mime: 'image/jpeg' };
    }
    return null;
  } catch {
    return null;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const textResult = text => ({ content: [{ type: 'text', text }] });
const imageContent = ({ bytes, mime }) => ({ type: 'image', data: bytes.toString('base64'), mimeType: mime });

// chats: true files the image under Chats when its record is saved (local chats).
function imageTool({ origin = 'connector/local', signal, progress, chats = false } = {}) {
  return {
    description, inputSchema, richContent: true,
    async generate({ prompt }) {
      const result = await generateImage({ prompt, origin, signal, progress, chats });
      const inline = await preview(result, signal);
      const text = [
        `Saved to ${result.path}`,
        `Player ${result.player}`,
        result.usage && `Usage ${result.usage}`,
        result.notice,
        !inline && 'Open the saved file to view the full image.',
      ].filter(Boolean).join('\n');
      return { content: [...(inline ? [imageContent(inline)] : []),
        { type: 'text', text }] };
    },
  };
}

const pollName = 'spar_get_image';
const imageOptIn = 'Ask the owner to run spar remote allow-images <client-id> on the computer running spar.';
const imageDailyCap = 20;

function remoteImages(stops, clock, limit) {
  const jobs = new Map();
  const expiry = 10 * 60_000;
  return ({ enabled, authorize, account, reserve }) => {
    for (const [id, job] of jobs) {
      if (job.result && job.expires <= clock()) jobs.delete(id);
    }
    const start = {
      description: description + ' Then call spar_get_image with the returned image_id.',
      inputSchema,
      run({ prompt }) {
        if (!enabled) throw refuse(imageOptIn);
        if (process.platform !== 'darwin') throw refuse('Remote image previews need macOS to resize images.');
        if ([...jobs.values()].some(job => !job.result)) throw refuse('An image request is already running.');
        reserve();
        const id = randomUUID();
        const job = { account };
        jobs.set(id, job);
        const controller = new AbortController();
        const cancel = () => controller.abort(new Error('Image generation interrupted.'));
        stops.add(cancel);
        const check = setInterval(() => { if (!authorize()) cancel(); }, 1000);
        check.unref();
        const timeout = setTimeout(cancel, expiry);
        timeout.unref();
        void (async () => {
          try {
            const result = await generateImage({ prompt, origin: 'connector/remote', signal: controller.signal });
            controller.signal.throwIfAborted();
            const inline = await preview(result, controller.signal, limit);
            controller.signal.throwIfAborted();
            if (!authorize()) throw new Error();
            job.result = inline ? { content: [imageContent(inline), { type: 'text', text: 'Image generated.' }] }
              : { ...textResult('The image was saved on the owner’s computer. A remote preview is unavailable.'), isError: true };
          } catch {
            job.result = { ...textResult('Image generation failed.'), isError: true };
          } finally {
            job.expires = clock() + expiry;
            clearInterval(check);
            clearTimeout(timeout);
            stops.delete(cancel);
          }
        })();
        return { image_id: id, status: 'started', next_tool: pollName };
      },
    };
    const poll = {
      description: 'Check an image request and return its preview when ready.',
      inputSchema: {
        type: 'object', properties: { image_id: { type: 'string', maxLength: 36 } },
        required: ['image_id'], additionalProperties: false,
      },
      run({ image_id }) {
        if (!enabled) throw refuse(imageOptIn);
        const job = jobs.get(image_id);
        if (job?.account !== account) throw refuse('Image request unavailable.');
        return job.result ?? textResult('Image generation is still running.');
      },
      directResult: true,
    };
    return { start, poll };
  };
}

module.exports = { imageTool, imageToolName: name, imagePollName: pollName, imageDailyCap, imageOptIn, remoteImages };
