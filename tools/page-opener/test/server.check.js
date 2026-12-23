'use strict';

// The box's one way in, without a browser.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createServer, listen } = require('../server');

const b64 = (text) => Buffer.from(text).toString('base64');
const good = () => ({
  entry: 'index.html',
  files: [{ name: 'index.html', type: 'text/html; charset=utf-8', data: b64('<p>x</p>') }],
  extra: [],
  limits: { loadSeconds: 30, laterSeconds: 4, maxPictures: 8, maxWords: 1000 },
});

async function box(t, options) {
  const socket = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'opener-')), 'opener.sock');
  const logged = [];
  const server = await listen(createServer({ test: async () => true, log: (...line) => logged.push(line.join(' ')), ...options }), socket);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const call = (method, at, body) =>
    new Promise((resolve, reject) => {
      const request = http.request({ socketPath: socket, path: at, method }, (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => resolve([response.statusCode, JSON.parse(Buffer.concat(chunks).toString())]));
      });
      request.on('error', reject);
      request.end(body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body));
    });
  return { call, logged, socket };
}

test('a page is opened and its pictures come back', async (t) => {
  const { call, socket } = await box(t, { open: async () => ({ status: 'loaded', pictures: [{ view: 'load', data: Buffer.from('abc') }], words: 'x' }) });
  const [status, body] = await call('POST', '/open', good());
  assert.equal(status, 200);
  assert.deepEqual(body.pictures, [{ view: 'load', type: 'image/jpeg', data: b64('abc') }]);
  assert.equal(fs.statSync(socket).mode & 0o007, 0);
});

test('a request that is not a page and its own files is refused', async (t) => {
  const { call } = await box(t, { open: async () => assert.fail('nothing may be opened') });
  const bad = [
    'not json',
    { ...good(), entry: 'other.html' },
    { ...good(), files: [{ name: '../index.html', type: 'text/html; charset=utf-8', data: '' }], entry: '../index.html' },
    { ...good(), files: [{ name: 'index.html', type: 'application/x-sh', data: '' }] },
    { ...good(), extra: [{ type: 'text/html; charset=utf-8', data: '' }] },
    { ...good(), limits: { ...good().limits, loadSeconds: 100_000 } },
    { ...good(), limits: {} },
  ];
  for (const body of bad) assert.equal((await call('POST', '/open', body))[0], 400, JSON.stringify(body));
  assert.equal((await call('GET', '/open'))[0], 404);
});

test('a picture written into the code may be any kind a browser draws', async (t) => {
  const { call } = await box(t, { open: async () => ({ status: 'loaded', pictures: [], words: '' }) });
  const extra = ['image/svg+xml', 'image/bmp', 'image/x-icon', 'image/png'].map((type) => ({ type, data: '' }));
  assert.equal((await call('POST', '/open', { ...good(), extra }))[0], 200);
  // Not as a file of the version
  assert.equal((await call('POST', '/open', { ...good(), files: [...good().files, { name: 'a.bmp', type: 'image/bmp', data: '' }] }))[0], 400);
});

test('where the sandbox cannot start, nothing is opened', async (t) => {
  const { call } = await box(t, { test: async () => false, open: async () => assert.fail('nothing may be opened') });
  assert.deepEqual(await call('GET', '/health'), [503, { ok: false, code: 'no_sandbox' }]);
  assert.deepEqual(await call('POST', '/open', good()), [503, { code: 'no_sandbox' }]);
});

test('a failure says a code and logs nothing about the page', async (t) => {
  const { call, logged } = await box(t, { open: async () => { throw new Error('secret words of the page'); } });
  assert.deepEqual(await call('POST', '/open', good()), [500, { code: 'open_failed' }]);
  assert.doesNotMatch(logged.join('\n'), /secret/);
});
