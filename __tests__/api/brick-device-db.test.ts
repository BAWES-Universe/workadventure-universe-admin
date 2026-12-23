/**
 * Linking a device to a person's Bricks (device link contract v2.2, checks A, B, C as far as records go, and G for
 * seats) against a real database: one press makes one device, a wrong, used or old code links nothing and is answered
 * alike, and a Brick that leaves its owner leaves their device. The device here is a key made in the test. Runs only with
 * ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/brick-device-db.test.ts
 */
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));
jest.mock('@/lib/tool-signin', () => ({ syncToolSignInNotices: jest.fn(async () => undefined) }));

import { prisma } from '@/lib/db';
import { signedText, digestOf } from '@/lib/brick-device/crypto';
import { approvePairing, cancelPairing, confirmPairing, openPairing, pairingState, pairingStatus, sendDigits, startPairing, type Started } from '@/lib/brick-device/pairing';
import { issueChallenge, resolveSeat, signIn, verifyDeviceToken } from '@/lib/brick-device/tokens';
import { changeDevice, disconnectDevice, listDevices } from '@/lib/brick-device/devices';
import { deleteBrick, undoBrickDelete } from '@/lib/brick-delete';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const people: string[] = [];
const keys: string[] = [];

async function person(name: string, listed = true) {
  const id = randomUUID().slice(0, 8);
  const email = `${name}-${id}-${tag}@example.test`;
  const user = await prisma.user.create({ data: { uuid: `${name}-${id}-${tag}`, email, name } });
  people.push(user.id);
  if (listed) process.env.BRICK_DEVICE_TEST_ACCOUNTS = `${process.env.BRICK_DEVICE_TEST_ACCOUNTS ?? ''},${email}`;
  return { id: user.id, email };
}

const brick = async (ownerId: string, name = 'Pip') =>
  (await prisma.bot.create({ data: { name: `${name}-${randomUUID().slice(0, 6)}`, ownerId, characterTextureId: 'brick-orange' } })).id;

/** A device as the gateway speaks for it. */
function device() {
  const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const publicKey = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  keys.push(publicKey);
  const signed = (purpose: 'start' | 'confirm' | 'signin', values: string[]) => sign('sha256', Buffer.from(signedText(purpose, values)), pair.privateKey).toString('base64url');
  const challenge = async (now?: Date) => {
    const answer = await issueChallenge(publicKey, null, now);
    if (!answer.ok) throw new Error(answer.error);
    return answer.challenge;
  };
  return {
    publicKey,
    async start(now?: Date): Promise<Started> {
      const nonce = await challenge(now);
      const answer = await startPairing(
        { publicKey, algorithm: 'ES256', model: 'Test Brick', firmwareVersion: '0.6.0', challenge: nonce, signature: signed('start', [nonce, publicKey, 'Test Brick', '0.6.0']) },
        now,
      );
      if (!answer.ok) throw new Error(answer.error);
      return answer;
    },
    async press(deviceCode: string, answer: 'link' | 'refuse' = 'link', now?: Date, approval?: string) {
      const state = await pairingState(deviceCode, now);
      const seen = approval ?? (state.state === 'confirm' ? state.approval : '');
      return confirmPairing({ deviceCode, answer, approval: seen, signature: signed('confirm', [deviceCode, answer, seen]) }, now);
    },
    async signIn(version = '0.6.0', now?: Date) {
      const nonce = await challenge(now);
      return signIn({ publicKey, challenge: nonce, firmwareVersion: version, signature: signed('signin', [nonce, publicKey, version]) }, now);
    },
  };
}

type Person = Awaited<ReturnType<typeof person>>;

/** The owner's side up to the press: digits typed, Bricks picked. */
async function approve(owner: Person, started: Started, botIds: string[], name = 'Pocket Brick') {
  expect(await sendDigits(owner, started.secret, started.code)).toMatchObject({ ok: true, state: 'claimed' });
  expect(await approvePairing(owner, started.secret, botIds, name)).toMatchObject({ ok: true, state: 'approved' });
}

async function link(owner: Person, botIds: string[], who = device()) {
  const started = await who.start();
  await approve(owner, started, botIds);
  const linked = await who.press(started.deviceCode);
  if (!linked.ok || !linked.linked) throw new Error('not linked');
  const found = await prisma.brickDevice.findUniqueOrThrow({ where: { publicKey: who.publicKey } });
  return { who, started, linked, deviceId: found.id };
}

const linkNumber = async (id: string) => (await prisma.brickDevice.findUniqueOrThrow({ where: { id } })).linkNumber;
const devicesOf = (ownerId: string) => prisma.brickDevice.count({ where: { ownerId } });
const wrong = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');

run('linking a device to a person’s Bricks, in a real database', () => {
  const before = process.env.BRICK_DEVICE_TEST_ACCOUNTS;

  afterAll(async () => {
    await prisma.brickDevicePairing.deleteMany({ where: { publicKey: { in: keys } } });
    await prisma.brickDeviceChallenge.deleteMany({ where: { publicKey: { in: keys } } });
    await prisma.userNotice.deleteMany({ where: { userId: { in: people } } });
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    process.env.BRICK_DEVICE_TEST_ACCOUNTS = before;
    await prisma.$disconnect();
  });

  it('links once: digits, Bricks, a press; the device gets its seats and a token, and the owner is told', async () => {
    const owner = await person('amal');
    const [first, second] = [await brick(owner.id), await brick(owner.id, 'Dot')];
    const who = device();
    const started = await who.start();
    expect(started.link).toContain(`#device=${started.secret}`);
    expect(await pairingState(started.deviceCode)).toEqual({ state: 'show_code' });
    // Nothing but digests is kept
    const kept = JSON.stringify(await prisma.brickDevicePairing.findFirstOrThrow({ where: { publicKey: who.publicKey } }));
    for (const secret of [started.secret, started.deviceCode]) expect(kept).not.toContain(secret);

    expect(await openPairing(owner, started.secret)).toMatchObject({ ok: true, state: 'open', model: 'Test Brick' });
    await approve(owner, started, [second, first], 'Desk');
    const state = await pairingState(started.deviceCode);
    expect(state).toMatchObject({ state: 'confirm', owner: 'amal' });
    expect(state.state === 'confirm' && state.bricks.length).toBe(2);
    expect(await devicesOf(owner.id)).toBe(0);

    const linked = await who.press(started.deviceCode);
    expect(linked).toMatchObject({ ok: true, linked: true, name: 'Desk', linkNumber: 1 });
    if (!linked.ok || !linked.linked) return;
    expect(linked.seats).toHaveLength(2);
    expect(await pairingStatus(owner, started.secret)).toMatchObject({ ok: true, state: 'linked' });
    // A device whose answer got lost sees "linked" and signs in with its key
    expect(await pairingState(started.deviceCode)).toEqual({ state: 'linked' });
    expect(await who.signIn()).toMatchObject({ ok: true, name: 'Desk' });
    expect((await listDevices(owner)).devices[0]).toMatchObject({ name: 'Desk', onNow: true, botIds: [second, first] });
    expect(await resolveSeat(linked.token, linked.seats[0].seat)).toMatchObject({ ok: true, botId: second });
    expect(await prisma.brickDeviceToken.count({ where: { digest: digestOf(linked.token) } })).toBe(1);
    expect(await prisma.userNotice.count({ where: { userId: owner.id, kind: 'brick-device' } })).toBe(1);
  });

  it('two presses that arrive together make one device', async () => {
    const owner = await person('bader');
    const own = await brick(owner.id);
    const who = device();
    const started = await who.start();
    await approve(owner, started, [own]);
    const state = await pairingState(started.deviceCode);
    const approval = state.state === 'confirm' ? state.approval : '';
    const answers = await Promise.all([who.press(started.deviceCode, 'link', undefined, approval), who.press(started.deviceCode, 'link', undefined, approval)]);
    expect(answers.filter((answer) => answer.ok)).toHaveLength(1);
    expect(await devicesOf(owner.id)).toBe(1);
    expect(await prisma.brickDeviceSeat.count({ where: { botId: own } })).toBe(1);
  });

  it('two people typing the digits of one link: one of them gets it, the other the same refusal as a wrong code', async () => {
    const [one, two] = [await person('carim'), await person('dana')];
    const started = await device().start();
    const answers = await Promise.all([sendDigits(one, started.secret, started.code), sendDigits(two, started.secret, started.code)]);
    expect(answers.filter((answer) => answer.ok)).toHaveLength(1);
    expect(answers.find((answer) => !answer.ok)).toMatchObject({ status: 404, code: 'bad_code' });
  });

  it('a link someone else claimed first is closed to the owner, and No on the device ends it', async () => {
    const [stranger, owner] = [await person('eve'), await person('farah')];
    const theirs = await brick(stranger.id);
    const who = device();
    const started = await who.start();
    await approve(stranger, started, [theirs]);
    // The device shows the stranger's name: its owner sees that and presses No
    expect(await pairingState(started.deviceCode)).toMatchObject({ state: 'confirm', owner: 'eve' });
    expect(await openPairing(owner, started.secret)).toMatchObject({ ok: false, code: 'bad_code' });
    expect(await who.press(started.deviceCode, 'refuse')).toEqual({ ok: true, linked: false });
    expect(await prisma.brickDevice.count({ where: { publicKey: who.publicKey } })).toBe(0);
    expect(await who.press(started.deviceCode, 'link')).toMatchObject({ ok: false });
  });

  it('the address alone links nothing: without the digits from the screen there is no device to approve', async () => {
    const owner = await person('ghada');
    const own = await brick(owner.id);
    const who = device();
    const started = await who.start();
    expect(await approvePairing(owner, started.secret, [own], 'X')).toMatchObject({ ok: false, code: 'bad_code' });
    expect(await who.press(started.deviceCode)).toMatchObject({ ok: false });
    expect(await devicesOf(owner.id)).toBe(0);
  });

  it('five wrong tries end the link, and the sixth try and the right digits after them link nothing', async () => {
    const owner = await person('hana');
    const started = await device().start();
    for (let tries = 0; tries < 6; tries++) {
      expect(await sendDigits(owner, started.secret, wrong(started.code))).toMatchObject({ ok: false, code: 'bad_code' });
    }
    expect((await prisma.brickDevicePairing.findUniqueOrThrow({ where: { secretDigest: digestOf(started.secret) } })).wrongTries).toBe(5);
    expect(await sendDigits(owner, started.secret, started.code)).toMatchObject({ ok: false, code: 'bad_code' });
    expect(await pairingState(started.deviceCode)).toEqual({ state: 'ended' });
  });

  it('wrong, old and used codes get the same words in the same shape', async () => {
    const owner = await person('iman');
    const own = await brick(owner.id);
    const used = await link(owner, [own]);
    const other = await person('jaber');
    const old = await device().start(new Date(Date.now() - 11 * 60_000));
    const live = await device().start();
    const answers = [
      await sendDigits(other, used.started.secret, used.started.code),
      await sendDigits(other, old.secret, old.code),
      await sendDigits(other, live.secret, wrong(live.code)),
      await sendDigits(other, 'x'.repeat(43), live.code),
    ];
    for (const answer of answers) expect(answer).toEqual(answers[0]);
    expect(answers[0]).toMatchObject({ ok: false, status: 404 });
    expect(await devicesOf(other.id)).toBe(0);
  });

  it('a second start ends the first', async () => {
    const owner = await person('khalil');
    const who = device();
    const first = await who.start();
    const second = await who.start();
    expect(await sendDigits(owner, first.secret, first.code)).toMatchObject({ ok: false });
    expect(await pairingState(first.deviceCode)).toEqual({ state: 'ended' });
    expect(await sendDigits(owner, second.secret, second.code)).toMatchObject({ ok: true });
  });

  it('a Brick handed over between the approval and the press is not linked', async () => {
    const [owner, taker] = [await person('lina'), await person('majed')];
    const own = await brick(owner.id);
    const who = device();
    const started = await who.start();
    await approve(owner, started, [own]);
    const state = await pairingState(started.deviceCode);
    await prisma.bot.update({ where: { id: own }, data: { ownerId: taker.id } });
    expect(await who.press(started.deviceCode, 'link', undefined, state.state === 'confirm' ? state.approval : '')).toMatchObject({ ok: false });
    expect(await devicesOf(owner.id)).toBe(0);
  });

  it('a press answers what the screen showed: a changed pick needs a new press', async () => {
    const owner = await person('nada');
    const [first, second] = [await brick(owner.id), await brick(owner.id)];
    const who = device();
    const started = await who.start();
    await approve(owner, started, [first]);
    const shown = await pairingState(started.deviceCode);
    expect(await approvePairing(owner, started.secret, [second], 'Pocket Brick')).toMatchObject({ ok: true });
    expect(await who.press(started.deviceCode, 'link', undefined, shown.state === 'confirm' ? shown.approval : '')).toMatchObject({ ok: false });
    expect(await who.press(started.deviceCode)).toMatchObject({ ok: true, linked: true });
  });

  it('only listed accounts may link; with the setting empty, nobody', async () => {
    const outside = await person('omar', false);
    const listed = await person('rana');
    const own = await brick(listed.id);
    const who = device();
    const started = await who.start();
    expect(await openPairing(outside, started.secret)).toMatchObject({ ok: false, code: 'not_allowed' });
    expect(await sendDigits(outside, started.secret, started.code)).toMatchObject({ ok: false, code: 'not_allowed' });
    await approve(listed, started, [own]);
    // Taken off the list between the approval and the press
    const state = await pairingState(started.deviceCode);
    const list = process.env.BRICK_DEVICE_TEST_ACCOUNTS;
    process.env.BRICK_DEVICE_TEST_ACCOUNTS = '';
    expect(await who.press(started.deviceCode, 'link', undefined, state.state === 'confirm' ? state.approval : '')).toMatchObject({ ok: false });
    expect(await openPairing(listed, started.secret)).toMatchObject({ ok: false, code: 'not_allowed' });
    process.env.BRICK_DEVICE_TEST_ACCOUNTS = list;
  });

  it('only the owner’s own Bricks can be picked or added', async () => {
    const [owner, other] = [await person('sami'), await person('tala')];
    const [own, theirs] = [await brick(owner.id), await brick(other.id)];
    const started = await device().start();
    expect(await sendDigits(owner, started.secret, started.code)).toMatchObject({ ok: true });
    expect(await approvePairing(owner, started.secret, [own, theirs], 'X')).toMatchObject({ ok: false, status: 400 });
    const { deviceId } = await link(owner, [own]);
    expect(await changeDevice(owner.id, deviceId, { botIds: [own, theirs] })).toMatchObject({ ok: false, status: 400 });
    expect(await changeDevice(owner.id, deviceId, { botIds: [] })).toMatchObject({ ok: false, status: 400 });
    expect(await changeDevice(other.id, deviceId, { name: 'Mine now' })).toMatchObject({ ok: false, status: 404 });
    expect(await disconnectDevice(other.id, deviceId)).toMatchObject({ ok: false, status: 404 });
  });

  it('cancel on the phone ends the link', async () => {
    const owner = await person('wafa');
    const own = await brick(owner.id);
    const who = device();
    const started = await who.start();
    await approve(owner, started, [own]);
    await cancelPairing(owner, started.secret);
    expect(await pairingState(started.deviceCode)).toEqual({ state: 'ended' });
    expect(await who.press(started.deviceCode)).toMatchObject({ ok: false });
  });

  it('adding a Brick keeps the link number and the other seats; taking one off raises it and ends the old token', async () => {
    const owner = await person('yara');
    const [first, second] = [await brick(owner.id), await brick(owner.id)];
    const { who, linked, deviceId } = await link(owner, [first]);
    expect(await changeDevice(owner.id, deviceId, { botIds: [first, second] })).toEqual({ ok: true });
    expect(await linkNumber(deviceId)).toBe(1);
    expect(await resolveSeat(linked.token, linked.seats[0].seat)).toMatchObject({ ok: true, botId: first });

    expect(await changeDevice(owner.id, deviceId, { botIds: [second] })).toEqual({ ok: true });
    expect(await linkNumber(deviceId)).toBe(2);
    expect(await verifyDeviceToken(linked.token)).toMatchObject({ ok: false });
    const again = await who.signIn();
    expect(again).toMatchObject({ ok: true, linkNumber: 2 });
    if (!again.ok) return;
    // A seat taken off a moment ago
    expect(await resolveSeat(again.token, linked.seats[0].seat)).toMatchObject({ ok: false });
    expect(await resolveSeat(again.token, again.seats[0].seat)).toMatchObject({ ok: true, botId: second });
  });

  it('a seat of another device gets nothing', async () => {
    const [one, two] = [await person('zain'), await person('aziz')];
    const a = await link(one, [await brick(one.id)]);
    const b = await link(two, [await brick(two.id)]);
    expect(await resolveSeat(a.linked.token, b.linked.seats[0].seat)).toMatchObject({ ok: false });
  });

  it('a deleted Brick leaves the device at once, and Undo does not bring its seat back', async () => {
    const owner = await person('basma');
    const [first, second] = [await brick(owner.id), await brick(owner.id)];
    const { who, linked, deviceId } = await link(owner, [first, second]);
    await deleteBrick(first, owner.id);
    expect(await linkNumber(deviceId)).toBe(2);
    expect(await verifyDeviceToken(linked.token)).toMatchObject({ ok: false });
    await undoBrickDelete(first, owner.id);
    expect((await listDevices(owner)).devices[0].botIds).toEqual([second]);
    const again = await who.signIn();
    expect(again.ok && again.seats.length).toBe(1);
  });

  it('with its last Brick handed over the device stays linked and empty', async () => {
    const [owner, taker] = [await person('dalal'), await person('essa')];
    const own = await brick(owner.id);
    const { who, linked, deviceId } = await link(owner, [own]);
    await prisma.bot.update({ where: { id: own }, data: { ownerId: taker.id } });
    expect(await linkNumber(deviceId)).toBe(2);
    expect(await resolveSeat(linked.token, linked.seats[0].seat)).toMatchObject({ ok: false });
    expect(await who.signIn()).toMatchObject({ ok: true, seats: [] });
    expect((await listDevices(taker)).devices).toEqual([]);
  });

  it('disconnect stops it at once: no token works, it cannot sign in, and it can be linked again', async () => {
    const owner = await person('fajr');
    const own = await brick(owner.id);
    const { who, linked, deviceId } = await link(owner, [own]);
    expect(await disconnectDevice(owner.id, deviceId)).toEqual({ ok: true });
    expect(await verifyDeviceToken(linked.token)).toMatchObject({ ok: false });
    expect(await resolveSeat(linked.token, linked.seats[0].seat)).toMatchObject({ ok: false });
    expect(await who.signIn()).toMatchObject({ ok: false, status: 401 });
    expect((await listDevices(owner)).devices).toEqual([]);
    expect(await prisma.userNotice.count({ where: { userId: owner.id, kind: 'brick-device', dismissedAt: null } })).toBe(0);
    expect(await prisma.brickDeviceEvent.findMany({ where: { deviceId }, select: { kind: true, byUserId: true }, orderBy: { at: 'asc' } })).toEqual([
      { kind: 'linked', byUserId: owner.id },
      { kind: 'disconnected', byUserId: owner.id },
    ]);

    const relinked = await link(owner, [own], who);
    expect(relinked.linked.linkNumber).toBeGreaterThan(2);
    expect(await verifyDeviceToken(linked.token)).toMatchObject({ ok: false });
  });

  it('a linked key cannot start a new link, a token runs out, and old firmware can be refused', async () => {
    const owner = await person('ghanim');
    const { who, linked, deviceId } = await link(owner, [await brick(owner.id)]);
    await expect(who.start()).rejects.toThrow('Refused');
    expect(await verifyDeviceToken(linked.token, new Date(Date.now() + 61 * 60_000))).toMatchObject({ ok: false });
    await prisma.brickDevice.update({ where: { id: deviceId }, data: { minFirmwareVersion: '0.7.0' } });
    expect(await who.signIn('0.6.9')).toMatchObject({ ok: false });
    expect(await who.signIn('0.10.0')).toMatchObject({ ok: true });
  });

  it('a challenge is good once, and a signature by another key is refused', async () => {
    const who = device();
    const other = device();
    const answer = await issueChallenge(who.publicKey, null);
    if (!answer.ok) throw new Error(answer.error);
    const forged = await signIn({ publicKey: who.publicKey, challenge: answer.challenge, firmwareVersion: '0.6.0', signature: 'AAAA' });
    expect(forged).toMatchObject({ ok: false, status: 401 });
    const wrongKey = await startPairing({ publicKey: other.publicKey, algorithm: 'ES256', model: 'Test Brick', firmwareVersion: '0.6.0', challenge: answer.challenge, signature: 'AAAA' });
    expect(wrongKey).toMatchObject({ ok: false, status: 401 });
  });

  it('deleting the account takes its devices with it', async () => {
    const owner = await person('huda');
    const { deviceId } = await link(owner, [await brick(owner.id)]);
    await prisma.user.delete({ where: { id: owner.id } });
    expect(await prisma.brickDevice.count({ where: { id: deviceId } })).toBe(0);
    expect(await prisma.brickDeviceToken.count({ where: { deviceId } })).toBe(0);
  });
});
