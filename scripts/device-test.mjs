#!/usr/bin/env node
// A test device for device linking: it does what a board and the gateway will do, so the whole path runs without either.
//
//   ORBIT_URL=http://localhost:3000 BRICK_DEVICE_GATEWAY_TOKEN=... node scripts/device-test.mjs
//
// It starts a link, prints the address and the six digits, waits while you approve it in Orbit, asks you to press Link or
// No, and then signs in again with its key. The key lives only in this run. For a test server and a test account.
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { createInterface } from 'node:readline/promises';

const base = (process.env.ORBIT_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const credential = process.env.BRICK_DEVICE_GATEWAY_TOKEN;
if (!credential) {
  console.error('Set BRICK_DEVICE_GATEWAY_TOKEN to the test server’s value.');
  process.exit(1);
}

const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const publicKey = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
const signed = (purpose, values) => sign('sha256', Buffer.from(['universe-device:v1', purpose, ...values].join('\n')), pair.privateKey).toString('base64url');
const digest = (secret) => createHash('sha256').update(secret).digest('hex');
const newSecret = () => randomBytes(32).toString('base64url');
const model = 'Test device (script)';
const firmwareVersion = '0.0.0';

async function call(path, body) {
  const response = await fetch(`${base}/api/devices/gateway/${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${credential}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${path}: ${response.status} ${data.error ?? ''}`);
  return data;
}

const { challenge } = await call('challenge', { publicKey });
const started = await call('start', { publicKey, algorithm: 'ES256', model, firmwareVersion, challenge, signature: signed('start', [challenge, publicKey, model, firmwareVersion]) });
console.log(`\nOpen (as a test account): ${started.link}\nDigits on the screen: ${started.code}\n`);

let state;
let shown = '';
for (;;) {
  state = await call('state', { deviceCode: started.deviceCode });
  if (state.state !== shown) console.log(`Screen: ${state.state}`);
  shown = state.state;
  if (state.state !== 'show_code') break;
  await new Promise((resolve) => setTimeout(resolve, started.interval * 1000));
}
if (state.state !== 'confirm') process.exit(0);

console.log(`Link to ${state.owner}?  ${state.bricks.map((brick) => brick.name).join(', ')}`);
const input = createInterface({ input: process.stdin, output: process.stdout });
const answer = (await input.question('Press Link? [y/N] ')).trim().toLowerCase() === 'y' ? 'link' : 'refuse';
input.close();

const secret = newSecret();
const nextDigest = answer === 'link' ? digest(secret) : '';
const confirmed = await call('confirm', {
  deviceCode: started.deviceCode,
  answer,
  approval: state.approval,
  nextDigest,
  signature: signed('confirm', [started.deviceCode, answer, state.approval, nextDigest]),
});
if (!confirmed.linked) {
  console.log('Not linked.');
  process.exit(0);
}
console.log(`Linked as “${confirmed.name}”: ${confirmed.seats.map((seat) => seat.name).join(', ')}`);

const nonce = (await call('challenge', { publicKey })).challenge;
const following = digest(newSecret());
const again = await call('signin', { publicKey, challenge: nonce, firmwareVersion, secret, nextDigest: following, signature: signed('signin', [nonce, publicKey, firmwareVersion, digest(secret), following]) });
console.log(`Signed in again (link number ${again.linkNumber}, ${again.seats.length} on it).`);
const now = await call('device', { token: again.token });
console.log(`On it now: ${now.seats.map((seat) => seat.name).join(', ')}`);
