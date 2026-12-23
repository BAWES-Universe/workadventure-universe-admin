'use strict';

// The page opener's only way in: HTTP over a unix socket in a folder shared with Orbit. The container has no network at all, so nothing else
// can reach it and it can reach nothing. It holds no database, key or session. It logs codes and counts, never anything about a page.

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { openPage, selfTest, VIEWS } = require('./open');

const SOCKET = process.env.PAGE_OPENER_SOCKET || '/run/page-opener/opener.sock';
/** Ceilings this box keeps whatever it is asked. Orbit's settings live inside them. */
const CEILING = { bodyBytes: 90 * 1024 * 1024, atOnce: 4, loadSeconds: 60, laterSeconds: 30, pictures: 16, words: 500_000, files: 1_000 };

/** Also taken for a picture written into the code: what a browser draws besides the kinds a version may carry. */
const INLINE_ONLY = new Set(['image/bmp', 'image/x-icon']);

const FILE_TYPES = new Set([
  'text/html; charset=utf-8', 'image/svg+xml',
  'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif',
]);
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const BASE = /^https?:\/\/[a-z0-9.-]+(?::\d{1,5})?\/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*$/i;

class Refused extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

const whole = (value, min, max) => {
  if (!Number.isInteger(value) || value < min || value > max) throw new Refused(400, 'bad_request');
  return value;
};

function fileOf(value, more) {
  if (!value || typeof value.type !== 'string' || !(FILE_TYPES.has(value.type) || more?.has(value.type)) || typeof value.data !== 'string') throw new Refused(400, 'bad_request');
  return { type: value.type, data: Buffer.from(value.data, 'base64') };
}

/** The request, checked: { entry, files: [{name,type,data}], extra: [{type,data}], limits: {...} }. */
function jobOf(body) {
  let value;
  try {
    value = JSON.parse(body.toString('utf8'));
  } catch {
    throw new Refused(400, 'bad_request');
  }
  const { entry, base, files, extra = [], limits = {} } = value || {};
  // The address viewers get the page from, so it is served under the same one here (nothing is ever fetched from it)
  if (base !== undefined && (typeof base !== 'string' || base.length > 500 || !BASE.test(base))) throw new Refused(400, 'bad_request');
  if (typeof entry !== 'string' || !Array.isArray(files) || !Array.isArray(extra) || files.length + extra.length > CEILING.files) throw new Refused(400, 'bad_request');
  const map = new Map();
  for (const file of files) {
    if (!file || typeof file.name !== 'string' || !NAME.test(file.name) || map.has(file.name)) throw new Refused(400, 'bad_request');
    map.set(file.name, fileOf(file));
  }
  const first = map.get(entry);
  if (!first || !(first.type.startsWith('text/html') || first.type === 'image/svg+xml')) throw new Refused(400, 'bad_request');
  const inline = extra.map((file) => fileOf(file, INLINE_ONLY));
  if (inline.some((file) => !file.type.startsWith('image/'))) throw new Refused(400, 'bad_request');
  return {
    entry,
    base,
    files: map,
    extra: inline,
    loadMs: whole(limits.loadSeconds, 1, CEILING.loadSeconds) * 1000,
    laterMs: whole(limits.laterSeconds, 0, CEILING.laterSeconds) * 1000,
    maxPictures: whole(limits.maxPictures, VIEWS, CEILING.pictures),
    maxWords: whole(limits.maxWords, 1, CEILING.words),
  };
}

function read(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > CEILING.bodyBytes) {
        reject(new Refused(413, 'too_large'));
        request.resume();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', () => reject(new Refused(400, 'bad_request')));
  });
}

function answer(response, status, body) {
  const text = JSON.stringify(body);
  response.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
  response.end(text);
}

function createServer({ open = openPage, test = selfTest, log = console.log } = {}) {
  let active = 0;
  let sandbox = null;
  const ready = async () => {
    if (sandbox !== true) sandbox = await test();
    return sandbox;
  };
  const server = http.createServer((request, response) => {
    void (async () => {
      if (request.method === 'GET' && request.url === '/health') {
        const ok = await ready();
        return answer(response, ok ? 200 : 503, ok ? { ok: true, active } : { ok: false, code: 'no_sandbox' });
      }
      if (request.method !== 'POST' || request.url !== '/open') return answer(response, 404, { code: 'not_found' });
      if (active >= CEILING.atOnce) {
        request.resume();
        return answer(response, 429, { code: 'busy' });
      }
      active += 1;
      try {
        const job = jobOf(await read(request));
        if (!(await ready())) return answer(response, 503, { code: 'no_sandbox' });
        const started = Date.now();
        const result = await open(job);
        log('[page-opener] opened', result.status, Date.now() - started, 'ms');
        return answer(response, 200, { ...result, pictures: result.pictures.map(({ view, data }) => ({ view, type: 'image/jpeg', data: data.toString('base64') })) });
      } finally {
        active -= 1;
      }
    })().catch((error) => {
      // Never the error's own text: it can quote the page
      const code = error instanceof Refused ? error.code : 'open_failed';
      if (!(error instanceof Refused)) {
        sandbox = null;
        log('[page-opener] failed', code);
      }
      if (!response.headersSent) answer(response, error instanceof Refused ? error.status : 500, { code });
    });
  });
  server.requestTimeout = 60_000;
  return server;
}

function listen(server, socket = SOCKET) {
  fs.mkdirSync(path.dirname(socket), { recursive: true });
  fs.rmSync(socket, { force: true });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socket, () => {
      // Only this box's user and group. Orbit's container reaches it as root, or by sharing the group.
      fs.chmodSync(socket, 0o660);
      resolve(server);
    });
  });
}

if (require.main === module) {
  listen(createServer()).then(
    () => console.log('[page-opener] listening'),
    () => {
      console.error('[page-opener] could not listen on its socket');
      process.exit(1);
    },
  );
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(0));
}

module.exports = { createServer, listen, jobOf, CEILING };
