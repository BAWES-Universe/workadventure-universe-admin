/**
 * A device whose key is sealed by its chip (PS256) against a real database: its link lasts through lost answers and
 * records put back, only "over" makes it forget, Unlink ends exactly the link it names, and a real account links only a
 * listed key. The device here is a key made in the test. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a
 * migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/brick-device-sealed-db.test.ts
 */
import { constants, generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from 'node:crypto';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));
jest.mock('@/lib/tool-signin', () => ({ syncToolSignInNotices: jest.fn(async () => undefined) }));
jest.mock('@/lib/push', () => ({ sendPush: jest.fn(async () => 0) }));
jest.mock('@/lib/notices', () => {
  const actual = jest.requireActual('@/lib/notices');
  return { ...actual, addNotice: jest.fn(actual.addNotice) };
});

import { prisma } from '@/lib/db';
import { mayLinkWith } from '@/lib/brick-device/allowed';
import { digestOf, readPublicKey, serverName, signedText, type Purpose } from '@/lib/brick-device/crypto';
import { approvePairing, confirmPairing, openPairing, pairingState, pairingStatus, sendDigits, startPairing, type Started } from '@/lib/brick-device/pairing';
import { bye, deviceByToken, issueChallenge, signIn } from '@/lib/brick-device/tokens';
import { disconnectDevice } from '@/lib/brick-device/devices';
import { addNotice } from '@/lib/notices';
import { sendPush } from '@/lib/push';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const HOST = 'device.example.test';
const tag = randomUUID().slice(0, 8);
const people: string[] = [];
const keys: string[] = [];
const names = ['BRICK_DEVICE_TEST_ACCOUNTS', 'BRICK_DEVICE_SEALED_KEYS', 'BRICK_DEVICE_HOST'] as const;
const before = Object.fromEntries(names.map((name) => [name, process.env[name]]));

async function person(name: string) {
  const id = randomUUID().slice(0, 8);
  const email = `${name}-${id}-${tag}@example.test`;
  const user = await prisma.user.create({ data: { uuid: `${name}-${id}-${tag}`, email, name } });
  people.push(user.id);
  return { id: user.id, email };
}
const testPerson = async (name: string) => {
  const made = await person(name);
  process.env.BRICK_DEVICE_TEST_ACCOUNTS = `${process.env.BRICK_DEVICE_TEST_ACCOUNTS ?? ''},${made.email}`;
  return made;
};
type Person = Awaited<ReturnType<typeof person>>;

const brick = async (ownerId: string) => (await prisma.bot.create({ data: { name: `Pip-${randomUUID().slice(0, 6)}`, ownerId, characterTextureId: 'brick-orange' } })).id;

const text = (key: KeyObject) => key.export({ type: 'spki', format: 'der' }).toString('base64url');
// Making an RSA key takes a moment, so the tests share two and take their records away in between
const pairs = [0, 1].map(() => generateKeyPairSync('rsa', { modulusLength: 3072 }));

const allow = (...publicKeys: string[]) => {
  process.env.BRICK_DEVICE_SEALED_KEYS = publicKeys.map(digestOf).join(',');
};

/** A sealed device as the gateway speaks for it. */
function sealed(which = 0) {
  const pair = pairs[which];
  const publicKey = text(pair.publicKey);
  keys.push(publicKey);
  const signed = (purpose: Purpose, values: string[], server = HOST, saltLength = 32) =>
    sign('sha256', Buffer.from(signedText(purpose, values, server)), { key: pair.privateKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength }).toString('base64url');
  const challenge = async (now?: Date) => {
    const answer = await issueChallenge(publicKey, null, now);
    if (!answer.ok) throw new Error(answer.error);
    return answer.challenge;
  };
  // What the device keeps of its link: the secret made at the press
  let secret = randomBytes(32).toString('base64url');
  const request = (nonce: string, held = secret, version = '0.9.24') => ({
    publicKey,
    challenge: nonce,
    firmwareVersion: version,
    secret: held,
    nextDigest: '',
    signature: signed('signin', [nonce, publicKey, version, digestOf(held)]),
  });
  return {
    publicKey,
    signed,
    challenge,
    request,
    get secret() {
      return secret;
    },
    /** A new link secret, as the device makes at each new link. */
    renew() {
      secret = randomBytes(32).toString('base64url');
    },
    signIn: async (held = secret, version = '0.9.24', now?: Date) => signIn(request(await challenge(now), held, version), now),
    async start(): Promise<Started> {
      const nonce = await challenge();
      const answer = await startPairing({ publicKey, algorithm: 'PS256', model: 'Test Brick', firmwareVersion: '0.9.24', challenge: nonce, signature: signed('start', [nonce, publicKey, 'Test Brick', '0.9.24']) });
      if (!answer.ok) throw new Error(answer.error);
      return answer;
    },
    async press(deviceCode: string, answer: 'link' | 'refuse' = 'link') {
      const state = await pairingState(deviceCode);
      const seen = state.state === 'confirm' ? state.approval : '';
      const nextDigest = answer === 'link' ? digestOf(secret) : '';
      return confirmPairing({ deviceCode, answer, approval: seen, nextDigest, signature: signed('confirm', [deviceCode, answer, seen, nextDigest]) });
    },
    async unlink(held = secret) {
      const nonce = await challenge();
      return bye({ publicKey, challenge: nonce, link: digestOf(held), signature: signed('bye', [nonce, publicKey, digestOf(held)]) });
    },
  };
}
type Sealed = ReturnType<typeof sealed>;

async function approve(owner: Person, started: Started, botIds: string[]) {
  expect(await sendDigits(owner, started.secret, started.code)).toMatchObject({ ok: true, state: 'claimed' });
  expect(await approvePairing(owner, started.secret, botIds, 'Pocket Brick', 1)).toMatchObject({ ok: true, state: 'approved' });
}

async function link(owner: Person, who: Sealed, botIds?: string[]) {
  who.renew();
  const started = await who.start();
  await approve(owner, started, botIds ?? [await brick(owner.id)]);
  const linked = await who.press(started.deviceCode);
  if (!linked.ok || !linked.linked) throw new Error('not linked');
  const found = await prisma.brickDevice.findUniqueOrThrow({ where: { publicKey: who.publicKey } });
  return { linked, started, deviceId: found.id };
}

const record = (publicKey: string) => prisma.brickDevice.findUnique({ where: { publicKey } });
/** What the person's phone was told, apart from the links that were made. */
const pushed = (userId: string) => jest.mocked(sendPush).mock.calls.filter(([to, , message]) => to === userId && message.title !== 'A device was linked').map(([, , message]) => message.title);
const notice = (userId: string, title: string) => prisma.userNotice.findFirstOrThrow({ where: { userId, title }, select: { body: true, href: true } });
const UNLINKED = 'Pocket Brick was unlinked';
const MOVED = 'Pocket Brick was linked to another account';

const kinds = async (deviceId: string) => (await prisma.brickDeviceEvent.findMany({ where: { deviceId }, orderBy: { at: 'asc' } })).map((event) => event.kind);
const titles = async (userId: string) => (await prisma.userNotice.findMany({ where: { userId, kind: 'brick-device', dismissedAt: null }, select: { title: true } })).map((notice) => notice.title);

async function forget() {
  await prisma.brickDevicePairing.deleteMany({ where: { publicKey: { in: keys } } });
  await prisma.brickDeviceChallenge.deleteMany({ where: { publicKey: { in: keys } } });
  await prisma.brickDevice.deleteMany({ where: { publicKey: { in: keys } } });
  await prisma.brickDeviceLimit.deleteMany({});
}

run('a device with a sealed key, in a real database', () => {
  jest.setTimeout(60_000);

  beforeEach(async () => {
    process.env.BRICK_DEVICE_HOST = HOST;
    process.env.BRICK_DEVICE_TEST_ACCOUNTS = '';
    process.env.BRICK_DEVICE_SEALED_KEYS = '';
    await forget();
  });

  afterAll(async () => {
    await forget();
    await prisma.userNotice.deleteMany({ where: { userId: { in: people } } });
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    for (const name of names) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
    await prisma.$disconnect();
  });

  it('takes RSA 3072 with the usual exponent and a 32-byte salt, and nothing else', async () => {
    const device = sealed();
    expect(readPublicKey(device.publicKey)).toMatchObject({ algorithm: 'PS256' });
    expect(device.publicKey.length).toBeGreaterThan(500);
    for (const other of [generateKeyPairSync('rsa', { modulusLength: 2048 }), generateKeyPairSync('rsa', { modulusLength: 3072, publicExponent: 3 }), generateKeyPairSync('rsa', { modulusLength: 4096 })]) {
      expect(readPublicKey(text(other.publicKey))).toBeNull();
    }
    for (const saltLength of [0, 20, constants.RSA_PSS_SALTLEN_MAX_SIGN]) {
      const nonce = await device.challenge();
      const request = { ...device.request(nonce), signature: device.signed('signin', [nonce, device.publicKey, '0.9.24', digestOf(device.secret)], HOST, saltLength) };
      expect(await signIn(request)).toMatchObject({ ok: false, status: 401 });
    }
    // The key names its own kind: a start that names the other one is malformed
    const nonce = await device.challenge();
    expect(await startPairing({ publicKey: device.publicKey, algorithm: 'ES256', model: 'Test Brick', firmwareVersion: '0.9.24', challenge: nonce, signature: device.signed('start', [nonce, device.publicKey, 'Test Brick', '0.9.24']) })).toMatchObject({ ok: false, status: 400 });
  });

  it('links a test account, and signs in with a secret that stays, also after 50 lost answers', async () => {
    const owner = await testPerson('amal');
    const device = sealed();
    const { deviceId } = await link(owner, device);
    const linked = await record(device.publicKey);
    expect(linked).toMatchObject({ algorithm: 'PS256', secretDigest: digestOf(device.secret), previousSecretDigest: null });
    for (let i = 1; i <= 50; i++) {
      // Each in its own ten minutes, as a device that is refused nothing but loses every answer
      const later = new Date(Date.now() + i * 11 * 60_000);
      expect(await device.signIn(device.secret, '0.9.24', later)).toMatchObject({ ok: true, name: 'Pocket Brick' });
    }
    expect(await record(device.publicKey)).toMatchObject({ secretDigest: digestOf(device.secret), linkNumber: linked!.linkNumber });
    expect(await kinds(deviceId)).toEqual(['linked']);
  });

  it('still signs in after the records are put back to an earlier moment of the same link', async () => {
    const owner = await testPerson('basma');
    const device = sealed();
    const { deviceId } = await link(owner, device);
    const earlier = await prisma.brickDevice.findUniqueOrThrow({ where: { id: deviceId } });
    for (let i = 0; i < 3; i++) expect(await device.signIn()).toMatchObject({ ok: true });
    await prisma.brickDeviceToken.deleteMany({ where: { deviceId } });
    await prisma.brickDevice.update({ where: { id: deviceId }, data: earlier });
    expect(await device.signIn()).toMatchObject({ ok: true });
  });

  it('a wrong secret is "over" for who sent it, and the link, its token and its seats stay as they were', async () => {
    const owner = await testPerson('dana');
    const device = sealed();
    const { linked, deviceId } = await link(owner, device);
    const earlier = await record(device.publicKey);
    expect(await device.signIn(randomBytes(32).toString('base64url'))).toEqual({ ok: false, status: 410, error: 'Over' });
    expect(await record(device.publicKey)).toEqual(earlier);
    expect(await deviceByToken(linked.token)).toMatchObject({ ok: true });
    expect(await prisma.brickDeviceSeat.count({ where: { deviceId } })).toBe(1);
    expect(await kinds(deviceId)).toEqual(['linked']);
    expect(await titles(owner.id)).toEqual(['A device was linked']);
  });

  it('refuses a copy of a link used with another device’s key, and a copy of a link that has ended', async () => {
    const owner = await testPerson('dima');
    const [device, other] = [sealed(), sealed(1)];
    const { deviceId } = await link(owner, device);
    const copy = device.secret;

    // Another device, never linked and then linked itself, holding the copy
    expect(await other.signIn(copy)).toMatchObject({ ok: false, status: 410 });
    expect(await record(other.publicKey)).toBeNull();
    await link(owner, other);
    const held = [await record(device.publicKey), await record(other.publicKey)];
    expect(await other.signIn(copy)).toMatchObject({ ok: false, status: 410 });
    // Under the first device's name, signed with the other key
    const nonce = await device.challenge();
    const signature = other.signed('signin', [nonce, device.publicKey, '0.9.24', digestOf(copy)]);
    expect(await signIn({ ...device.request(nonce, copy), signature })).toMatchObject({ ok: false, status: 401 });
    // Nor does the copy unlink anything from there
    expect(await other.unlink(copy)).toEqual({ ok: true });
    expect([await record(device.publicKey), await record(other.publicKey)]).toEqual(held);

    // The link ends: the copy is over, on its own device too
    expect(await device.signIn(copy)).toMatchObject({ ok: true });
    await disconnectDevice(owner.id, deviceId);
    expect(await device.signIn(copy)).toMatchObject({ ok: false, status: 410 });
  });

  it('refuses a bye sent twice over one challenge', async () => {
    const owner = await testPerson('rana');
    const device = sealed();
    const { deviceId } = await link(owner, device);
    const nonce = await device.challenge();
    const digest = digestOf(device.secret);
    const once = { publicKey: device.publicKey, challenge: nonce, link: digest, signature: device.signed('bye', [nonce, device.publicKey, digest]) };
    expect(await bye(once)).toEqual({ ok: true });
    expect(await bye(once)).toMatchObject({ ok: false, status: 409 });
    expect(await kinds(deviceId)).toEqual(['linked', 'unlinked']);
  });

  it('with no server name, a start, a press and a bye wait, and the link stays', async () => {
    const owner = await testPerson('sana');
    const device = sealed();
    await link(owner, device);
    const earlier = await record(device.publicKey);
    const started = await device.start();
    await approve(owner, started, [await brick(owner.id)]);
    const nonce = await device.challenge();
    process.env.BRICK_DEVICE_HOST = '';
    expect(await startPairing({ publicKey: device.publicKey, algorithm: 'PS256', model: 'Test Brick', firmwareVersion: '0.9.24', challenge: nonce, signature: device.signed('start', [nonce, device.publicKey, 'Test Brick', '0.9.24']) })).toMatchObject({ ok: false, status: 503 });
    expect(await device.press(started.deviceCode)).toMatchObject({ ok: false, status: 503 });
    expect(await device.unlink()).toMatchObject({ ok: false, status: 503 });
    expect(await record(device.publicKey)).toEqual(earlier);
  });

  it('answers in the order of the table', async () => {
    const owner = await testPerson('eman');
    const device = sealed();

    // No such device, also after a start that was never pressed
    expect(await device.signIn()).toMatchObject({ ok: false, status: 410 });
    await device.start();
    expect(await device.signIn()).toMatchObject({ ok: false, status: 410 });
    const { deviceId } = await link(owner, device);
    await prisma.brickDeviceLimit.deleteMany({});

    // Wrong shape: a next secret, or no secret at all
    expect(await signIn({ ...device.request(await device.challenge()), nextDigest: digestOf('next') })).toMatchObject({ ok: false, status: 400 });
    expect(await signIn({ ...device.request(await device.challenge()), secret: 'short' })).toMatchObject({ ok: false, status: 400 });
    // No server name: nothing is checked, and nothing is over
    process.env.BRICK_DEVICE_HOST = '';
    expect(await signIn(device.request(await device.challenge()))).toMatchObject({ ok: false, status: 503 });
    process.env.BRICK_DEVICE_HOST = 'device.example.test:443';
    expect(serverName()).toBeNull();
    process.env.BRICK_DEVICE_HOST = ' Device.Example.TEST ';
    expect(serverName()).toBe(HOST);
    // A bad signature, before anything about the link is looked at
    const bad = { ...device.request(await device.challenge(), 'x'.repeat(43)), signature: 'A'.repeat(512) };
    expect(await signIn(bad)).toMatchObject({ ok: false, status: 401 });
    // A challenge used twice
    const once = device.request(await device.challenge());
    expect(await signIn(once)).toMatchObject({ ok: true });
    expect(await signIn(once)).toMatchObject({ ok: false, status: 409 });
    // Another link's secret comes before an old firmware and a key that is off the list
    await prisma.brickDevice.update({ where: { id: deviceId }, data: { minFirmwareVersion: '1.0.0' } });
    expect(await device.signIn('y'.repeat(43))).toMatchObject({ ok: false, status: 410 });
    process.env.BRICK_DEVICE_TEST_ACCOUNTS = '';
    expect(await device.signIn()).toEqual({ ok: false, status: 401, error: 'Refused' });
    allow(device.publicKey);
    expect(await device.signIn()).toMatchObject({ ok: false, status: 426 });
    await prisma.brickDevice.update({ where: { id: deviceId }, data: { minFirmwareVersion: null } });
    expect(await device.signIn()).toMatchObject({ ok: true });
    // The link ended by its owner
    await disconnectDevice(owner.id, deviceId);
    expect(await device.signIn()).toMatchObject({ ok: false, status: 410 });
    // Too many tries
    let last;
    for (let i = 0; i < 70; i++) last = await issueChallenge(device.publicKey, null);
    expect(last).toMatchObject({ ok: false, status: 429 });
  });

  it('refuses a signature made for another server, another purpose or another link', async () => {
    const owner = await testPerson('farah');
    const device = sealed();
    await link(owner, device);
    const values = (nonce: string) => [nonce, device.publicKey, '0.9.24', digestOf(device.secret)];
    for (const wrong of [
      (nonce: string) => device.signed('signin', values(nonce), 'other.example.test'),
      (nonce: string) => device.signed('bye', values(nonce)),
      (nonce: string) => device.signed('signin', [nonce, device.publicKey, '0.9.24', digestOf('another link')]),
    ]) {
      const nonce = await device.challenge();
      expect(await signIn({ ...device.request(nonce), signature: wrong(nonce) })).toMatchObject({ ok: false, status: 401 });
    }
    const nonce = await device.challenge();
    const link_ = digestOf(device.secret);
    expect(await bye({ publicKey: device.publicKey, challenge: nonce, link: link_, signature: device.signed('bye', [nonce, device.publicKey, digestOf('another link')]) })).toMatchObject({ ok: false, status: 401 });
  });

  it('bye ends the link it names, once, and answers the same whatever Orbit holds', async () => {
    const owner = await testPerson('ghada');
    const device = sealed();
    const { linked, deviceId } = await link(owner, device);
    expect(await device.unlink()).toEqual({ ok: true });
    expect(await record(device.publicKey)).toMatchObject({ revokedAt: expect.any(Date) });
    expect(await deviceByToken(linked.token)).toMatchObject({ ok: false });
    expect(await prisma.brickDeviceSeat.count({ where: { deviceId } })).toBe(0);
    expect(await kinds(deviceId)).toEqual(['linked', 'unlinked']);
    // The owner is told, and the notice that said it was linked goes
    expect(await titles(owner.id)).toEqual([UNLINKED]);
    expect(await notice(owner.id, UNLINKED)).toEqual({ body: 'This was done on the device. Your Bricks are safe.', href: '/admin/devices' });
    expect(pushed(owner.id)).toEqual([UNLINKED]);
    // Once per link: not for a bye sent again, nor for the ended link trying again
    expect(await device.unlink()).toEqual({ ok: true });
    expect(await kinds(deviceId)).toEqual(['linked', 'unlinked']);
    expect(await device.signIn()).toMatchObject({ ok: false, status: 410 });
    expect(await titles(owner.id)).toEqual([UNLINKED]);
    expect(pushed(owner.id)).toEqual([UNLINKED]);
    // A key Orbit has never seen
    expect(await sealed(1).unlink()).toEqual({ ok: true });
  });

  it('a bye for an old link leaves the new one alone', async () => {
    const owner = await testPerson('hala');
    const device = sealed();
    await link(owner, device);
    const old = device.secret;
    const { deviceId } = await link(owner, device);
    expect(await device.unlink(old)).toEqual({ ok: true });
    expect(await record(device.publicKey)).toMatchObject({ revokedAt: null });
    expect(await device.signIn()).toMatchObject({ ok: true });
    expect(await kinds(deviceId)).toEqual(['linked', 'replaced', 'linked']);
    expect(pushed(owner.id)).toEqual([]);
  });

  it('a wiped device links over its old link: it lasts until the press, for the same owner', async () => {
    const owner = await testPerson('iman');
    const device = sealed();
    const first = await link(owner, device);
    const old = device.secret;
    device.renew();
    const started = await device.start();
    // The old link stays until the press
    expect(await device.signIn(old)).toMatchObject({ ok: true });
    await approve(owner, started, [await brick(owner.id)]);
    expect(await device.press(started.deviceCode)).toMatchObject({ ok: true, linked: true });
    const row = await record(device.publicKey);
    expect(row).toMatchObject({ id: first.deviceId, ownerId: owner.id, revokedAt: null, secretDigest: digestOf(device.secret) });
    expect(row!.linkNumber).toBeGreaterThan(first.linked.linkNumber);
    expect(await deviceByToken(first.linked.token)).toMatchObject({ ok: false });
    expect(await device.signIn(old)).toMatchObject({ ok: false, status: 410 });
    // The same owner: only the notice of the new link
    expect(await titles(owner.id)).toEqual(['A device was linked']);
    expect(pushed(owner.id)).toEqual([]);
  });

  it('a No on the device leaves the old link as it was', async () => {
    const owner = await testPerson('jana');
    const device = sealed();
    await link(owner, device);
    const earlier = await record(device.publicKey);
    const started = await device.start();
    await approve(owner, started, [await brick(owner.id)]);
    expect(await device.press(started.deviceCode, 'refuse')).toMatchObject({ ok: true, linked: false });
    expect(await record(device.publicKey)).toEqual(earlier);
  });

  it('another owner takes the device over by the press, and the first owner is told, not by whom', async () => {
    const [first, second] = [await testPerson('khaled'), await testPerson('lina')];
    const device = sealed();
    const before_ = await link(first, device);
    const old = device.secret;
    const after = await link(second, device);
    expect(after.deviceId).not.toBe(before_.deviceId);
    expect(await record(device.publicKey)).toMatchObject({ ownerId: second.id, revokedAt: null });
    expect((await record(device.publicKey))!.linkNumber).toBeGreaterThan(before_.linked.linkNumber);
    expect(await deviceByToken(before_.linked.token)).toMatchObject({ ok: false });
    expect(await device.signIn(old)).toMatchObject({ ok: false, status: 410 });
    expect(await titles(first.id)).toEqual([MOVED]);
    expect(await notice(first.id, MOVED)).toEqual({ body: 'It left your account. Your Bricks are safe.', href: '/admin/devices' });
    expect(pushed(first.id)).toEqual([MOVED]);
    expect(await titles(second.id)).toEqual(['A device was linked']);
    expect(pushed(second.id)).toEqual([]);
  });

  it('two presses by another owner at once tell the first owner once', async () => {
    const [first, second] = [await testPerson('yara'), await testPerson('zain')];
    const device = sealed();
    await link(first, device);
    device.renew();
    const started = await device.start();
    await approve(second, started, [await brick(second.id)]);
    await Promise.all([device.press(started.deviceCode), device.press(started.deviceCode)]);
    expect(await titles(first.id)).toEqual([MOVED]);
    expect(pushed(first.id)).toEqual([MOVED]);
  });

  it('says nothing about a link its owner ended with Disconnect', async () => {
    const [first, second] = [await testPerson('adel'), await testPerson('bader')];
    const device = sealed();
    const { deviceId } = await link(first, device);
    await disconnectDevice(first.id, deviceId);
    expect(await device.unlink()).toEqual({ ok: true });
    await link(second, device);
    expect(await titles(first.id)).toEqual([]);
    expect(pushed(first.id)).toEqual([]);
  });

  it.each([
    ['push', () => jest.mocked(sendPush).mockRejectedValue(new Error('no push service')), () => jest.mocked(sendPush).mockResolvedValue(0)],
    ['notice', () => jest.mocked(addNotice).mockRejectedValue(new Error('not written')), () => jest.mocked(addNotice).mockImplementation(jest.requireActual('@/lib/notices').addNotice)],
  ])('a %s that fails undoes neither the unlink nor the new link', async (_what, fail, mend) => {
    const [first, second] = [await testPerson('dalal'), await testPerson('faisal')];
    const device = sealed();
    await link(first, device);
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    fail();
    try {
      // Taken over: the press still answers, and the link is the new owner's
      await link(second, device);
      expect(await record(device.publicKey)).toMatchObject({ ownerId: second.id, revokedAt: null });
      expect(await device.unlink()).toEqual({ ok: true });
      expect(await record(device.publicKey)).toMatchObject({ revokedAt: expect.any(Date) });
    } finally {
      mend();
      log.mockRestore();
    }
  });

  it('two presses over a live link at once make one new link', async () => {
    const owner = await testPerson('maha');
    const device = sealed();
    const { deviceId } = await link(owner, device);
    device.renew();
    const started = await device.start();
    await approve(owner, started, [await brick(owner.id)]);
    const both = await Promise.all([device.press(started.deviceCode), device.press(started.deviceCode)]);
    expect(both.map((answer) => answer.ok).sort()).toEqual([false, true]);
    expect(await kinds(deviceId)).toEqual(['linked', 'replaced', 'linked']);
    expect(await device.signIn()).toMatchObject({ ok: true });
  });

  it('a real account links only a listed sealed key', async () => {
    const owner = await person('noor');
    const own = [await brick(owner.id)];
    const device = sealed();
    const started = await device.start();

    // Nothing is listed: nobody but a test account, whatever the address says
    for (const answer of [await openPairing(owner, started.secret), await openPairing(owner, 'z'.repeat(43)), await pairingStatus(owner, started.secret)]) {
      expect(answer).toMatchObject({ ok: false, status: 403 });
    }
    expect(await mayLinkWith(owner, started.secret)).toBe(false);
    // Another key is listed
    allow(text(pairs[1].publicKey));
    expect(await openPairing(owner, started.secret)).toMatchObject({ ok: false, status: 403 });
    expect(await mayLinkWith(owner, started.secret)).toBe(false);
    // A link that isn't found says no more than that
    expect(await openPairing(owner, 'z'.repeat(43))).toMatchObject({ ok: false, status: 404 });

    allow(text(pairs[1].publicKey), device.publicKey);
    expect(await mayLinkWith(owner, started.secret)).toBe(true);
    expect(await openPairing(owner, started.secret)).toMatchObject({ ok: true, state: 'open' });
    await approve(owner, started, own);
    // Taken off between the approval and the press: no link
    allow(text(pairs[1].publicKey));
    expect(await device.press(started.deviceCode)).toMatchObject({ ok: false, status: 401 });
    allow(device.publicKey);
    expect(await device.press(started.deviceCode)).toMatchObject({ ok: true, linked: true });
    expect(await device.signIn()).toMatchObject({ ok: true });

    // Taken off later: it stops at the next sign-in and keeps its link
    process.env.BRICK_DEVICE_SEALED_KEYS = '';
    expect(await device.signIn()).toMatchObject({ ok: false, status: 401 });
    expect(await record(device.publicKey)).toMatchObject({ revokedAt: null });
    // Unlink still works for it
    expect(await device.unlink()).toEqual({ ok: true });
  });

  it('counts no malformed entry as a listed key', async () => {
    const owner = await person('tala');
    const device = sealed();
    const started = await device.start();
    process.env.BRICK_DEVICE_SEALED_KEYS = `x, ${digestOf(device.publicKey).slice(0, 63)}, ${device.publicKey}`;
    expect(await mayLinkWith(owner, started.secret)).toBe(false);
    // As with nothing listed: "not allowed", also for a link that doesn't exist
    expect(await openPairing(owner, 'z'.repeat(43))).toMatchObject({ ok: false, status: 403 });
    process.env.BRICK_DEVICE_SEALED_KEYS = `x,${digestOf(device.publicKey).toUpperCase()}`;
    expect(await mayLinkWith(owner, started.secret)).toBe(true);
  });

  it('a linked device with the other kind of key can’t start over its link', async () => {
    const owner = await testPerson('wafa');
    const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const publicKey = text(pair.publicKey);
    keys.push(publicKey);
    const signed = (purpose: Purpose, values: string[]) => sign('sha256', Buffer.from(signedText(purpose, values)), pair.privateKey).toString('base64url');
    const start = async () => {
      const answer = await issueChallenge(publicKey, null);
      if (!answer.ok) throw new Error(answer.error);
      return startPairing({ publicKey, algorithm: 'ES256', model: 'Test Brick', firmwareVersion: '0.6.0', challenge: answer.challenge, signature: signed('start', [answer.challenge, publicKey, 'Test Brick', '0.6.0']) });
    };
    const started = await start();
    if (!started.ok) throw new Error(started.error);
    await approve(owner, started, [await brick(owner.id)]);
    const state = await pairingState(started.deviceCode);
    const approval = state.state === 'confirm' ? state.approval : '';
    const nextDigest = digestOf(randomBytes(32).toString('base64url'));
    expect(await confirmPairing({ deviceCode: started.deviceCode, answer: 'link', approval, nextDigest, signature: signed('confirm', [started.deviceCode, 'link', approval, nextDigest]) })).toMatchObject({ ok: true, linked: true });
    const earlier = await record(publicKey);
    expect(await start()).toMatchObject({ ok: false, status: 401 });
    expect(await record(publicKey)).toEqual(earlier);
  });

  it('a real account can’t link the other kind of key, with a sealed one listed or not', async () => {
    const owner = await person('omar');
    allow(sealed().publicKey);
    const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const publicKey = text(pair.publicKey);
    keys.push(publicKey);
    process.env.BRICK_DEVICE_SEALED_KEYS += `,${digestOf(publicKey)}`;
    const answer = await issueChallenge(publicKey, null);
    if (!answer.ok) throw new Error(answer.error);
    const signature = sign('sha256', Buffer.from(signedText('start', [answer.challenge, publicKey, 'Test Brick', '0.6.0'])), pair.privateKey).toString('base64url');
    const started = await startPairing({ publicKey, algorithm: 'ES256', model: 'Test Brick', firmwareVersion: '0.6.0', challenge: answer.challenge, signature });
    if (!started.ok) throw new Error(started.error);
    expect(await openPairing(owner, started.secret)).toMatchObject({ ok: false, status: 403 });
    expect(await sendDigits(owner, started.secret, started.code)).toMatchObject({ ok: false, status: 403 });
    expect(await mayLinkWith(owner, started.secret)).toBe(false);
  });
});
