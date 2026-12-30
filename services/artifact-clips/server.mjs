import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const MAX_BODY = 25 * 1024 * 1024;
const run = promisify(execFile);

function validStep(step) {
  if (!step || !Number.isInteger(step.t) || step.t < 0 || step.t >= 10000) return false;
  if ('tap' in step) {
    return !('key' in step) && !('hold' in step) && Array.isArray(step.tap) && step.tap.length === 2 &&
      step.tap.every((n, i) => Number.isFinite(n) && n >= 0 && n < [640, 384][i]);
  }
  return typeof step.key === 'string' && /^(?:[a-zA-Z0-9]|Space|Enter|Arrow(?:Left|Right|Up|Down))$/.test(step.key) &&
    (step.hold === undefined || (Number.isInteger(step.hold) && step.hold > 0 && step.hold <= 10000));
}

export function accepted(input) {
  return typeof input?.document === 'string' && input.document.startsWith('<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"') &&
    Array.isArray(input.play) && input.play.length <= 10 && input.play.every(validStep) &&
    Array.isArray(input.media) && input.media.length <= 256 && input.media.every(item =>
      typeof item?.name === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(item.name) &&
      !item.name.includes('..') && !/^index\./i.test(item.name) && typeof item.body === 'string');
}

async function record(input, deadline) {
  const dir = await mkdtemp('/tmp/orbit-clip-');
  try {
    const page = await mkdtemp(join(dir, 'page-'));
    await writeFile(join(page, 'index.html'), input.document);
    for (const { name, body } of input.media) {
      await writeFile(join(page, name), Buffer.from(body, 'base64'), { flag: 'wx' });
    }
    // Run the browser in its own process with its own HOME and temporary files. No service credentials.
    const { stdout } = await run(process.execPath, [fileURLToPath(new URL('./capture.mjs', import.meta.url)), page, JSON.stringify(input.play)], {
      cwd: dir, env: { PATH: process.env.PATH, TMPDIR: dir, HOME: dir },
      timeout: Math.max(1, deadline - Date.now()), killSignal: 'SIGKILL',
    });
    const result = JSON.parse(stdout);
    if (!result.clip) return result;
    return {
      clip: await readFile(join(dir, 'clip.mp4'), 'base64'),
      moments: await Promise.all([1, 2, 3].map(n => readFile(join(dir, n + '.png'), 'base64'))),
    };
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
}

export function clipService(user, password, capture = record, leave = () => process.exit(1)) {
  if (!user || !password) throw new Error('A service sign-in is required');
  const expected = Buffer.from('Basic ' + Buffer.from(user + ':' + password).toString('base64'));
  let busy = false;
  let leaving = false;
  return createServer({ requestTimeout: 15000, headersTimeout: 5000 }, async (request, response) => {
    const reply = (status, body) => {
      response.writeHead(status, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json', Connection: 'close' });
      response.end(JSON.stringify(body));
    };
    const actual = Buffer.from(request.headers.authorization ?? '');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return reply(401);
    if (request.method === 'GET' && request.url === '/health') return reply(200, { ready: !busy });
    if (request.method !== 'POST' || request.url !== '/clip') return reply(404);
    if (Number(request.headers['content-length']) > MAX_BODY) return reply(413);
    if (busy) return reply(429);
    busy = true;
    const deadline = Date.now() + 45000;
    try {
      const parts = [];
      let size = 0;
      for await (const part of request) {
        size += part.length;
        if (size > MAX_BODY) return reply(413);
        parts.push(part);
      }
      let data;
      try {
        data = JSON.parse(Buffer.concat(parts).toString('utf8'));
      } catch {
        return reply(400);
      }
      if (!accepted(data)) return reply(400);
      reply(200, await capture(data, deadline));
    } catch (error) {
      // A supervisor starts a fresh container after a hard timeout so even a stuck renderer is gone.
      if (error.killed) {
        leaving = true;
        // The caller may have gone already: then nothing is left to wait for
        if (response.destroyed) return leave();
        response.once('close', leave);
        return reply(504);
      }
      reply(503);
    } finally {
      busy = leaving;
    }
  });
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  clipService(process.env.CLIP_USER, process.env.CLIP_PASSWORD).listen(3000, '0.0.0.0');
}
