/**
 * Linking a device to a person's Bricks (device link contract v2.2, checks A, B, C as far as records go, and G for
 * seats) against a real database: one press makes one device, a wrong, used or old code links nothing and is answered
 * alike, and a Brick that leaves its owner leaves their device. The device here is a key made in the test. Runs only with
 * ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/brick-device-db.test.ts
 */
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));
jest.mock('@/lib/tool-signin', () => ({ syncToolSignInNotices: jest.fn(async () => undefined) }));

import { prisma } from '@/lib/db';
import { signedText, digestOf } from '@/lib/brick-device/crypto';
import { approvePairing, cancelPairing, confirmPairing, nameOnDevice, openPairing, pairingState, pairingStatus, sendDigits, startPairing, type Started } from '@/lib/brick-device/pairing';
import { deviceByToken, issueChallenge, mintToken, resolveSeat, signIn, verifyDeviceToken } from '@/lib/brick-device/tokens';
import { changeDevice, disconnectDevice, listDevices, tidyDeviceRows } from '@/lib/brick-device/devices';
import { speechReserved } from '@/lib/speech-reserved';
import { claimSpeech, recordSpoken, redeemTicket, startTurn, turnIdOf, turnLive, turnStillOn } from '@/lib/brick-device/turns';
import { reserveVoiceNote } from '@/lib/voice-note-turns';
import { checkVoiceAllowance, voiceRepliesLeft } from '@/lib/voice-allowance';
import { deleteBrick, undoBrickDelete } from '@/lib/brick-delete';
import { saveMeterSettings } from '@/lib/meter';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
// Reserving a voice note opens the hearing key, and the database job sets no key of its own
process.env.ENCRYPTION_KEY ||= '0'.repeat(64);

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
  const newSecret = () => randomBytes(32).toString('base64url');
  // What the board keeps: the secret Orbit knows of, and the one it stored before sending
  let secret = newSecret();
  let pending: string | null = null;
  /** A sign-in over a given challenge, well signed. */
  const sendWith = (nonce: string, held: string, nextSecret: string, version = '0.6.0', now?: Date) => {
    const nextDigest = digestOf(nextSecret);
    return signIn({ publicKey, challenge: nonce, firmwareVersion: version, secret: held, nextDigest, signature: signed('signin', [nonce, publicKey, version, digestOf(held), nextDigest]) }, now);
  };
  /** One sign-in as sent, with no bookkeeping: what a copy of the storage, or a lost answer, amounts to. */
  const send = async (held: string, nextSecret: string, version = '0.6.0', now?: Date) => sendWith(await challenge(now), held, nextSecret, version, now);
  return {
    sendWith,
    startWith: (nonce: string, version = '0.6.0') =>
      startPairing({ publicKey, algorithm: 'ES256', model: 'Test Brick', firmwareVersion: version, challenge: nonce, signature: signed('start', [nonce, publicKey, 'Test Brick', version]) }),
    challenge,
    publicKey,
    newSecret,
    send,
    get secret() {
      return secret;
    },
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
      const nextDigest = answer === 'link' ? digestOf(secret) : '';
      return confirmPairing({ deviceCode, answer, approval: seen, nextDigest, signature: signed('confirm', [deviceCode, answer, seen, nextDigest]) }, now);
    },
    async signIn(version = '0.6.0', now?: Date) {
      pending ??= newSecret();
      const answer = await send(secret, pending, version, now);
      if (answer.ok) [secret, pending] = [pending, null];
      return answer;
    },
  };
}

type Person = Awaited<ReturnType<typeof person>>;

/** The owner's side up to the press: digits typed, Bricks picked. */
async function approve(owner: Person, started: Started, botIds: string[], name = 'Pocket Brick', speech = 1) {
  expect(await sendDigits(owner, started.secret, started.code)).toMatchObject({ ok: true, state: 'claimed' });
  expect(await approvePairing(owner, started.secret, botIds, name, speech)).toMatchObject({ ok: true, state: 'approved' });
}

async function link(owner: Person, botIds: string[], who = device(), speech = 1) {
  const started = await who.start();
  await approve(owner, started, botIds, 'Pocket Brick', speech);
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

  it('a wrong code typed late leaves a finished link as it finished', async () => {
    const owner = await person('huda');
    const bot = await brick(owner.id);
    const who = await link(owner, [bot]);
    await prisma.brickDevicePairing.update({ where: { secretDigest: digestOf(who.started.secret) }, data: { wrongTries: 4 } });

    expect(await sendDigits(owner, who.started.secret, wrong(who.started.code))).toMatchObject({ ok: false, code: 'bad_code' });
    expect(await pairingStatus(owner, who.started.secret)).toMatchObject({ ok: true, state: 'linked' });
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

  it('a picked Brick deleted before the press ends the link for the device and the phone alike', async () => {
    const owner = await person('rana');
    // One of two picks goes, then the only pick
    for (const picks of [2, 1]) {
      const bricks = [await brick(owner.id), await brick(owner.id)].slice(0, picks);
      const started = await device().start();
      await approve(owner, started, bricks);
      await deleteBrick(bricks[0], owner.id);
      expect(await pairingState(started.deviceCode)).toEqual({ state: 'ended' });
      await expect(pairingStatus(owner, started.secret)).resolves.toMatchObject({ ok: true, state: 'ended' });
    }
  });

  it('the phone hears of a deleted pick also while the device is away, and a press alone ends it too', async () => {
    const owner = await person('dana');
    const bricks = [await brick(owner.id), await brick(owner.id)];
    const away = await device().start();
    await approve(owner, away, bricks);
    const who = device();
    const pressing = await who.start();
    await approve(owner, pressing, bricks);
    const shown = await pairingState(pressing.deviceCode);
    await deleteBrick(bricks[1], owner.id);

    await expect(pairingStatus(owner, away.secret)).resolves.toMatchObject({ ok: true, state: 'ended' });
    expect(await who.press(pressing.deviceCode, 'link', undefined, shown.state === 'confirm' ? shown.approval : '')).toMatchObject({ ok: false });
    await expect(pairingStatus(owner, pressing.secret)).resolves.toMatchObject({ ok: true, state: 'ended' });
    expect(await devicesOf(owner.id)).toBe(0);
  });

  it('a firmware version that could not sign in cannot link, and one that links signs in', async () => {
    const owner = await person('reem');
    const botId = await brick(owner.id);
    const who = device();
    await expect(who.startWith(await who.challenge(), '1.0 beta')).resolves.toMatchObject({ ok: false, status: 400 });

    const started = await who.startWith(await who.challenge(), '1.0-beta');
    if (!started.ok) throw new Error(started.error);
    await approve(owner, started, [botId]);
    await expect(who.press(started.deviceCode)).resolves.toMatchObject({ ok: true, linked: true });
    await expect(who.signIn('1.0-beta')).resolves.toMatchObject({ ok: true });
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

  it('cancel says where the link ended up: stopped, or already linked by a press that came first', async () => {
    const owner = await person('noor');
    const botId = await brick(owner.id);
    const stopped = await device().start();
    await approve(owner, stopped, [botId]);
    await expect(cancelPairing(owner, stopped.secret)).resolves.toMatchObject({ ok: true, state: 'ended' });

    const { started, deviceId } = await link(owner, [botId]);
    await expect(cancelPairing(owner, started.secret)).resolves.toMatchObject({ ok: true, state: 'linked', deviceId });
    // The device is still theirs to disconnect
    await expect(listDevices(owner)).resolves.toMatchObject({ devices: [expect.objectContaining({ id: deviceId })] });

    const other = await person('sami');
    await expect(cancelPairing(other, started.secret)).resolves.toMatchObject({ ok: false, code: 'bad_code' });
  });

  it('a cancel and a press that arrive together agree on one answer', async () => {
    const owner = await person('hala');
    const botId = await brick(owner.id);
    for (let round = 0; round < 5; round++) {
      const who = device();
      const started = await who.start();
      await approve(owner, started, [botId]);
      const [cancelled, pressed] = await Promise.all([cancelPairing(owner, started.secret), who.press(started.deviceCode)]);
      const linked = (await prisma.brickDevice.count({ where: { publicKey: who.publicKey, revokedAt: null } })) === 1;
      expect(cancelled).toMatchObject({ ok: true, state: linked ? 'linked' : 'ended' });
      expect(pressed.ok).toBe(linked);
    }
  });

  it('sign-ins, asks by token and a disconnect at once never wait on each other both ways', async () => {
    const owner = await person('rami');
    const botId = await brick(owner.id);
    for (let round = 0; round < 5; round++) {
      const { who, linked, deviceId } = await link(owner, [botId]);
      const work = [
        ...Array.from({ length: 4 }, () => deviceByToken(linked.token)),
        who.signIn(),
        ...Array.from({ length: 4 }, () => resolveSeat(linked.token, linked.seats[0].seat)),
        disconnectDevice(owner.id, deviceId),
      ];
      // Every one is answered: a deadlock would reject
      await expect(Promise.all(work)).resolves.toHaveLength(work.length);
      await expect(verifyDeviceToken(linked.token)).resolves.toMatchObject({ ok: false });
    }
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
    expect(await who.signIn('0.6.9')).toMatchObject({ ok: false, status: 426 });
    expect(await who.signIn('0.10.0')).toMatchObject({ ok: true });
  });

  it('a challenge is good once, and a signature by another key is refused', async () => {
    const who = device();
    const other = device();
    const answer = await issueChallenge(who.publicKey, null);
    if (!answer.ok) throw new Error(answer.error);
    const forged = await signIn({ publicKey: who.publicKey, challenge: answer.challenge, firmwareVersion: '0.6.0', secret: who.secret, nextDigest: digestOf('next'), signature: 'AAAA' });
    expect(forged).toMatchObject({ ok: false, status: 401 });
    const wrongKey = await startPairing({ publicKey: other.publicKey, algorithm: 'ES256', model: 'Test Brick', firmwareVersion: '0.6.0', challenge: answer.challenge, signature: 'AAAA' });
    expect(wrongKey).toMatchObject({ ok: false, status: 401 });
  });

  describe('a spoken turn (checks C, E and G)', () => {
    const spoken = () => `dev:${randomBytes(16).toString('base64url')}`;
    const hashOf = (sound: string) => digestOf(sound);
    const CLAIM = 'claim-of-this-bot-server';
    const claim = (turnId: string, name = CLAIM) => claimSpeech({ turnId, claim: name, seconds: 20, payer: 'universe-ai' });
    const spokenAs = (input: { turnId: string; seconds: number; payer: string }, name = CLAIM) => recordSpoken({ ...input, claim: name });
    const ask = (token: string, seat: string, turn: string, over: { contentHash?: string; seconds?: number } = {}, now?: Date) =>
      startTurn({ token, seat, turn, contentHash: over.contentHash ?? hashOf('sound'), seconds: over.seconds ?? 4 }, now);

    async function talking(name: string) {
      const owner = await person(name);
      const own = await brick(owner.id);
      const linked = await link(owner, [own]);
      return { owner, own, ...linked, seat: linked.linked.seats[0].seat, token: linked.linked.token };
    }

    async function ticketFor(token: string, seat: string, turn: string) {
      const answer = await ask(token, seat, turn);
      if (!answer.ok || !('ticket' in answer)) throw new Error('no ticket');
      return answer.ticket;
    }

    it('signing in, asking for turns and disconnecting at once never deadlock', async () => {
      const { who, owner, deviceId, seat, token } = await talking('deadlock');
      const outcomes: PromiseSettledResult<unknown>[] = [];
      let current = token;
      for (let round = 0; round < 12; round++) {
        const [signed, ...asked] = await Promise.allSettled([who.signIn(), ...Array.from({ length: 6 }, () => ask(current, seat, spoken()))]);
        outcomes.push(signed, ...asked);
        if (signed.status === 'fulfilled' && (signed.value as { ok: boolean }).ok) current = (signed.value as { token: string }).token;
      }
      outcomes.push(...(await Promise.allSettled([disconnectDevice(owner.id, deviceId), ...Array.from({ length: 6 }, () => ask(current, seat, spoken()))])));
      expect(outcomes.filter((outcome) => outcome.status === 'rejected')).toEqual([]);
    }, 60_000);

    it('the bot server may work on a turn until the device is disconnected, and speaks its answer once', async () => {
      const { owner, own, deviceId, seat, token } = await talking('speaking');
      const turn = spoken();
      await ticketFor(token, seat, turn);
      const turnId = turnIdOf(deviceId, seat, turn);
      expect(await turnStillOn(turnId)).toBe(true);
      expect(await turnStillOn(turnIdOf(deviceId, seat, spoken()))).toBe(false);
      expect(await turnStillOn('dev:nothing')).toBe(false);

      await prisma.voiceReplyUse.create({ data: { botId: own, turnId, personKey: `person:${owner.id}`, seconds: 60 } });
      // Nothing was claimed yet, so there is nothing to put in the books
      expect(await spokenAs({ turnId, seconds: 3, payer: 'universe-ai' })).toBe(false);
      expect((await Promise.all([claim(turnId), claim(turnId, 'another-bot-server-claim')])).sort()).toEqual([false, true]);
      const winner = (await prisma.brickDeviceTurn.findFirstOrThrow({ where: { deviceId } })).speechClaim as string;
      const loser = winner === CLAIM ? 'another-bot-server-claim' : CLAIM;
      // Its answer lost, the same claim is asked again and is still yes; any other is no
      expect(await claim(turnId, winner)).toBe(true);
      expect(await claim(turnId, loser)).toBe(false);
      expect(await spokenAs({ turnId, seconds: 0, payer: 'universe-ai' }, loser)).toBe(false);

      await disconnectDevice(owner.id, deviceId);
      expect(await turnStillOn(turnId)).toBe(false);
      // The sound was made all the same: it is counted, once, and the hold it kept ends
      expect(await spokenAs({ turnId, seconds: 3, payer: 'universe-ai' }, winner)).toBe(true);
      expect(await spokenAs({ turnId, seconds: 3, payer: 'universe-ai' }, winner)).toBe(true);
      expect(await claim(turnId, winner)).toBe(false);
      const events = await prisma.meterEvent.findMany({ where: { botId: own, kind: 'speech' } });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ personId: owner.id, payerKind: 'universe', unit: 'second', basis: 'unknown' });
      expect(Number(events[0].quantity)).toBe(3);
      expect((await prisma.voiceReplyUse.findFirstOrThrow({ where: { botId: own, turnId } })).seconds).toBe(0);
      expect(await spokenAs({ turnId, seconds: 601, payer: 'universe-ai' })).toBe(false);
      expect(await spokenAs({ turnId, seconds: 3, payer: 'nobody' })).toBe(false);
    });

    it('a link made without being told it can talk cannot, until it is linked again', async () => {
      const owner = await person('badr');
      const own = await brick(owner.id);
      const who = device();
      const silent = await link(owner, [own], who, 0);
      const seat = silent.linked.seats[0].seat;
      expect(await ask(silent.linked.token, seat, spoken())).toMatchObject({ ok: true, reason: 'no-brick' });
      expect(await prisma.brickDeviceTurn.count({ where: { deviceId: silent.deviceId } })).toBe(0);

      await disconnectDevice(owner.id, silent.deviceId);
      const again = await link(owner, [own], who);
      expect(await ask(again.linked.token, again.linked.seats[0].seat, spoken())).toHaveProperty('ticket');
    });

    // An Orbit from before talking can run over this database (a roll back): it writes these rows without a word of the yes
    it('a yes is gone once its link ends, also when an Orbit that knows nothing of it ends the link and links again', async () => {
      const { own, deviceId } = await talking('nadia');
      await prisma.brickDeviceSeat.deleteMany({ where: { deviceId } });
      await prisma.brickDevice.update({ where: { id: deviceId }, data: { revokedAt: new Date(), linkNumber: { increment: 1 } } });
      await prisma.brickDevice.update({ where: { id: deviceId }, data: { revokedAt: null, linkNumber: { increment: 1 } } });
      const seat = await prisma.brickDeviceSeat.create({ data: { id: randomUUID(), deviceId, botId: own, place: 0 } });
      const { token } = await prisma.$transaction((tx) => mintToken(tx, deviceId, new Date()));
      expect(await ask(token, seat.id, spoken())).toMatchObject({ ok: true, reason: 'no-brick' });
    });

    it('an approval given again on an earlier screen does not keep the yes of the one before it', async () => {
      const owner = await person('rami');
      const own = await brick(owner.id);
      const who = device();
      const started = await who.start();
      await approve(owner, started, [own]);
      await prisma.brickDevicePairing.updateMany({ where: { publicKey: who.publicKey, state: 'approved' }, data: { state: 'approved', botIds: [own], deviceName: 'Pocket Brick' } });
      await who.press(started.deviceCode);
      expect((await prisma.brickDevice.findUniqueOrThrow({ where: { publicKey: who.publicKey } })).speechVersion).toBe(0);
    });

    it('a Brick taken off the device leaves the yes, and talking goes on with the others', async () => {
      const owner = await person('huda');
      const bricks = [await brick(owner.id), await brick(owner.id)];
      const linked = await link(owner, bricks);
      await prisma.brickDeviceSeat.delete({ where: { id: linked.linked.seats[1].seat } });
      expect((await prisma.brickDevice.findUniqueOrThrow({ where: { id: linked.deviceId } })).speechVersion).toBe(1);
    });

    it('a turn begun on a link that may not talk is neither handed over, worked on nor spoken', async () => {
      const { deviceId, seat, token } = await talking('dalal');
      const turn = spoken();
      const ticket = await ticketFor(token, seat, turn);
      await prisma.brickDevice.update({ where: { id: deviceId }, data: { speechVersion: 0 } });
      expect(await redeemTicket(ticket)).toBeNull();
      expect(await turnStillOn(turnIdOf(deviceId, seat, turn))).toBe(false);
      expect(await claim(turnIdOf(deviceId, seat, turn))).toBe(false);
    });

    it('sound claimed and never reported is held on the month, then counted once as the longest it may have been', async () => {
      const { owner, own, deviceId, seat, token } = await talking('faisal');
      const turn = spoken();
      await ticketFor(token, seat, turn);
      const turnId = turnIdOf(deviceId, seat, turn);
      expect(await claimSpeech({ turnId, claim: CLAIM, seconds: 0, payer: 'universe-ai' })).toBe(false);
      expect(await claimSpeech({ turnId, claim: CLAIM, seconds: 20, payer: 'nobody' })).toBe(false);
      expect(await claim(turnId, 'short')).toBe(false);
      // The middle of a month, so that the minutes after the claim are in the same one whenever this runs
      const at = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 15, 12));
      expect(await claimSpeech({ turnId, claim: CLAIM, seconds: 20, payer: 'universe-ai' }, at)).toBe(true);
      // The Brick goes: the count does not go with it
      await prisma.bot.delete({ where: { id: own } });

      const held = (at: Date) => prisma.$transaction((tx) => speechReserved(tx, { personKey: `person:${owner.id}`, replySeconds: 30, now: at }));
      // For the first minutes the voice reply's own hold covers it; after that the claim itself does
      expect((await held(new Date(at.getTime() + 60_000))).mine).toBe(0);
      const later = new Date(at.getTime() + 11 * 60_000);
      expect((await held(later)).mine).toBe(20);

      const sweep = Math.max(Date.now(), at.getTime());
      await tidyDeviceRows(new Date(sweep + 61 * 60_000));
      await tidyDeviceRows(new Date(sweep + 62 * 60_000));
      const events = await prisma.meterEvent.findMany({ where: { personId: owner.id, kind: 'speech' } });
      expect(events).toHaveLength(1);
      expect(Number(events[0].quantity)).toBe(20);
      expect((await held(later)).mine).toBe(0);
      expect(await prisma.brickDeviceTurn.count({ where: { deviceId } })).toBe(0);
    });

    it('a claim and the voice reply taken right after it are counted once, with no gap when the reply’s hold ends', async () => {
      const { owner, own, deviceId, seat, token } = await talking('salwa');
      // Speech on Universe AI is refused until a super admin has set the month's limits, and each database test file sets what it needs
      await saveMeterSettings({ speechCeilingSeconds: 1_000_000_000, speechMemberCeilingSeconds: 100_000_000 }, owner.id);
      const turn = spoken();
      await ticketFor(token, seat, turn);
      const turnId = turnIdOf(deviceId, seat, turn);
      const { uuid } = await prisma.user.findUniqueOrThrow({ where: { id: owner.id }, select: { uuid: true } });
      // In the bot server's order: the claim, then the voice reply
      const at = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 15, 12));
      expect(await claimSpeech({ turnId, claim: CLAIM, seconds: 20, payer: 'universe-ai' }, at)).toBe(true);
      expect(await checkVoiceAllowance(own, { userId: uuid, isGuest: false, turnId }, new Date(at.getTime() + 1_000))).toMatchObject({ allowed: true });
      const reply = (await prisma.voiceReplyUse.findFirstOrThrow({ where: { botId: own, turnId } })).seconds!;
      const held = async (after: number) => (await prisma.$transaction((tx) => speechReserved(tx, { personKey: `person:${owner.id}`, replySeconds: 30, now: new Date(at.getTime() + after) }))).mine;

      expect(await held(5 * 60_000)).toBe(reply);
      // From ten minutes after the claim the claim itself counts, while the reply's hold still has its last second
      expect(await held(10 * 60_000)).toBe(reply + 20);
      expect(await held(10 * 60_000 + 2_000)).toBe(20);
    });

    it('sound that was claimed and certainly not made leaves nothing in the books', async () => {
      const { owner, deviceId, seat, token } = await talking('ghada');
      const turn = spoken();
      await ticketFor(token, seat, turn);
      const turnId = turnIdOf(deviceId, seat, turn);
      expect(await claim(turnId)).toBe(true);
      expect(await spokenAs({ turnId, seconds: 0, payer: 'universe-ai' })).toBe(true);
      await tidyDeviceRows(new Date(Date.now() + 61 * 60_000));
      expect(await prisma.meterEvent.count({ where: { personId: owner.id, kind: 'speech' } })).toBe(0);
    });

    it('sound that was certainly not made does not cost them a spoken reply', async () => {
      const { owner, own, deviceId, seat, token } = await talking('jana');
      // Speech on Universe AI is refused until a super admin has set the month's limits, and each database test file sets what it needs
      await saveMeterSettings({ speechCeilingSeconds: 1_000_000_000, speechMemberCeilingSeconds: 100_000_000 }, owner.id);
      const turns = await Promise.all([spoken(), spoken()].map(async (turn) => {
        const turned = await redeemTicket(await ticketFor(token, seat, turn));
        if (!turned) throw new Error('no turn');
        return { turnId: turnIdOf(deviceId, seat, turn), userId: turned.person.uuid };
      }));
      const { userId } = turns[0];
      const left = async () => (await voiceRepliesLeft(own, { userId }))?.left;
      const all = await left();
      expect(all).toBeGreaterThan(0);

      // The place was taken and its answer never reached the bot server, which makes no sound and says so, twice
      expect(await claim(turns[0].turnId)).toBe(true);
      expect((await checkVoiceAllowance(own, { userId, turnId: turns[0].turnId })).allowed).toBe(true);
      expect(await left()).toBe((all as number) - 1);
      expect(await spokenAs({ turnId: turns[0].turnId, seconds: 0, payer: 'universe-ai' })).toBe(true);
      expect(await spokenAs({ turnId: turns[0].turnId, seconds: 0, payer: 'universe-ai' })).toBe(true);
      expect(await left()).toBe(all);

      // The same when the report comes before any claim did
      await checkVoiceAllowance(own, { userId, turnId: turns[1].turnId });
      expect(await spokenAs({ turnId: turns[1].turnId, seconds: 0, payer: 'universe-ai' })).toBe(true);
      expect(await left()).toBe(all);
      expect(await prisma.voiceReplyUse.count({ where: { botId: own } })).toBe(0);
    });

    it('a voice reply asked for late, after nothing was made, takes none of theirs', async () => {
      const { own, deviceId, seat, token } = await talking('hind');
      const turns = await Promise.all([spoken(), spoken()].map(async (turn) => {
        const turned = await redeemTicket(await ticketFor(token, seat, turn));
        if (!turned) throw new Error('no turn');
        return { turnId: turnIdOf(deviceId, seat, turn), userId: turned.person.uuid };
      }));
      const { userId } = turns[0];
      const left = async () => (await voiceRepliesLeft(own, { userId }))?.left;
      const all = await left();

      // The bot server stopped waiting and said nothing was made; its ask for the reply arrives only then. With and without a claim
      expect(await claim(turns[0].turnId)).toBe(true);
      for (const { turnId } of turns) {
        expect(await spokenAs({ turnId, seconds: 0, payer: 'universe-ai' })).toBe(true);
        expect((await checkVoiceAllowance(own, { userId, turnId })).allowed).toBe(false);
        expect(await spokenAs({ turnId, seconds: 0, payer: 'universe-ai' })).toBe(true);
      }
      expect(await left()).toBe(all);
      expect(await prisma.voiceReplyUse.count({ where: { botId: own } })).toBe(0);
    });

    it('a claim taken back before it arrives is spent, and nothing is ever booked for it', async () => {
      const { owner, deviceId, seat, token } = await talking('hadi');
      const turn = spoken();
      await ticketFor(token, seat, turn);
      const turnId = turnIdOf(deviceId, seat, turn);
      expect(await spokenAs({ turnId, seconds: 3, payer: 'universe-ai' })).toBe(false);
      expect(await spokenAs({ turnId, seconds: 0, payer: 'universe-ai' })).toBe(true);
      expect(await claim(turnId)).toBe(false);
      await tidyDeviceRows(new Date(Date.now() + 61 * 60_000));
      expect(await prisma.meterEvent.count({ where: { personId: owner.id, kind: 'speech' } })).toBe(0);
    });

    it('an account that goes keeps its claimed seconds in the total, under nobody’s name', async () => {
      const { owner, own, deviceId, seat, token } = await talking('iman');
      const turn = spoken();
      await ticketFor(token, seat, turn);
      expect(await claim(turnIdOf(deviceId, seat, turn))).toBe(true);
      await prisma.bot.delete({ where: { id: own } });
      await prisma.user.delete({ where: { id: owner.id } });
      expect(await prisma.brickDevice.count({ where: { id: deviceId } })).toBe(0);

      await tidyDeviceRows(new Date(Date.now() + 61 * 60_000));
      const events = await prisma.meterEvent.findMany({ where: { botId: own, kind: 'speech' } });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ personId: null, personKey: 'unknown', payerKind: 'universe' });
      expect(Number(events[0].quantity)).toBe(20);
    });

    it('disconnecting takes the yes to talking with it, so an older server cannot bring it back', async () => {
      const { owner, deviceId } = await talking('jude');
      await disconnectDevice(owner.id, deviceId);
      expect((await prisma.brickDevice.findUniqueOrThrow({ where: { id: deviceId } })).speechVersion).toBe(0);
    });

    it('one ticket for one turn, used once, naming the person only to the bot server', async () => {
      const { owner, own, deviceId, seat, token } = await talking('noura');
      const turn = spoken();
      const answer = await ask(token, seat, turn);
      expect(answer).toMatchObject({ ok: true, longestSeconds: 300 });
      // The gateway learns neither who owns the device nor which Brick it is
      expect(JSON.stringify(answer)).not.toContain(owner.id);
      expect(JSON.stringify(answer)).not.toContain(own);
      if (!answer.ok || !('ticket' in answer)) throw new Error('no ticket');
      expect(JSON.stringify(await prisma.brickDeviceTurn.findMany({ where: { deviceId } }))).not.toContain(answer.ticket);

      const [first, second] = await Promise.all([redeemTicket(answer.ticket), redeemTicket(answer.ticket)]);
      const got = first ?? second;
      expect([first, second].filter(Boolean)).toHaveLength(1);
      expect(got).toMatchObject({ botId: own, deviceId, turnId: turnIdOf(deviceId, seat, turn), contentHash: hashOf('sound'), seconds: 4 });
      expect(got?.turnId).toBe(`dev:${deviceId}:${seat}:${turn.slice(4)}`);
      expect(got?.person.uuid).toContain('noura');
      expect(await redeemTicket(answer.ticket)).toBeNull();
    });

    it('a late ticket, another turn’s ticket and a made-up one are refused', async () => {
      const { seat, token } = await talking('omar');
      const late = await ticketFor(token, seat, spoken());
      expect(await redeemTicket(late, new Date(Date.now() + 61_000))).toBeNull();
      expect(await redeemTicket('bdu_nope')).toBeNull();
      expect(await redeemTicket(token)).toBeNull();
      // A newer ticket for a turn replaces the older one
      const turn = spoken();
      const older = await ticketFor(token, seat, turn);
      const newer = await ticketFor(token, seat, turn);
      expect(await redeemTicket(older)).toBeNull();
      expect(await redeemTicket(newer)).toMatchObject({ ok: true });
    });

    it('the same turn again is the same turn; with other bytes or another seat it is refused', async () => {
      const owner = await person('qais');
      const [first, second] = [await brick(owner.id), await brick(owner.id)];
      const { linked, deviceId } = await link(owner, [first, second]);
      const turn = spoken();
      const [one, two] = linked.seats.map((seat) => seat.seat);
      await Promise.all([ask(linked.token, one, turn), ask(linked.token, one, turn)]);
      expect(await prisma.brickDeviceTurn.count({ where: { deviceId } })).toBe(1);
      expect(await ask(linked.token, one, turn, { contentHash: hashOf('other') })).toMatchObject({ ok: true, reason: 'failed' });
      expect(await ask(linked.token, two, turn)).toMatchObject({ ok: true, reason: 'failed' });
      expect(await prisma.brickDeviceTurn.count({ where: { deviceId } })).toBe(1);
    });

    it('refuses a seat of another device, a note too long, a bad token and a malformed ask', async () => {
      const one = await talking('rami');
      const two = await talking('sami');
      expect(await ask(one.token, two.seat, spoken())).toMatchObject({ ok: true, reason: 'no-brick' });
      expect(await ask(one.token, one.seat, spoken(), { seconds: 302 })).toMatchObject({ ok: true, reason: 'too-long', longestSeconds: 300 });
      expect(await ask('bdt_nope', one.seat, spoken())).toMatchObject({ ok: false, status: 401 });
      for (const bad of [ask(one.token, one.seat, 'dev:short'), ask(one.token, one.seat, spoken(), { seconds: 1.5 }), ask(one.token, one.seat, spoken(), { contentHash: 'x' })]) {
        expect(await bad).toMatchObject({ ok: false, status: 400 });
      }
      expect(await prisma.brickDeviceTurn.count({ where: { deviceId: one.deviceId } })).toBe(0);
    });

    it('says from the link’s own record whether it may act: talk only until it is linked again under the new warning', async () => {
      const owner = await person('zeina');
      const own = await brick(owner.id);
      const handed = async (token: string, seat: string) => {
        const turn = await redeemTicket(await ticketFor(token, seat, spoken()));
        if (!turn) throw new Error('no turn');
        return turn;
      };
      const old = await link(owner, [own]);
      const before = await handed(old.linked.token, old.linked.seats[0].seat);
      expect(before).toMatchObject({ canAct: false, linkNumber: await linkNumber(old.deviceId) });
      expect(await disconnectDevice(owner.id, old.deviceId)).toEqual({ ok: true });
      const again = await link(owner, [own], old.who, 2);
      expect(again.deviceId).toBe(old.deviceId);
      const after = await handed(again.linked.token, again.linked.seats[0].seat);
      expect(after.canAct).toBe(true);
      expect(after.linkNumber).toBeGreaterThan(before.linkNumber);
    });

    it('nothing more is live after a disconnect', async () => {
      const { owner, deviceId, seat, token } = await talking('tala');
      const turn = spoken();
      const ticket = await ticketFor(token, seat, turn);
      expect(await turnLive({ token, turn })).toEqual({ ok: true, live: true });
      expect(await turnLive({ token, turn: spoken() })).toEqual({ ok: true, live: false });
      expect(await disconnectDevice(owner.id, deviceId)).toEqual({ ok: true });
      expect(await turnLive({ token, turn })).toMatchObject({ ok: false, status: 401 });
      expect(await redeemTicket(ticket)).toBeNull();
    });

    it('a Brick handed over in the middle: nothing more, also after the device signs in again', async () => {
      const owner = await person('walid');
      const taker = await person('xena');
      const [gone, kept] = [await brick(owner.id), await brick(owner.id)];
      const { who, linked } = await link(owner, [gone, kept]);
      const seat = linked.seats[0].seat;
      const turn = spoken();
      const ticket = await ticketFor(linked.token, seat, turn);
      await prisma.bot.update({ where: { id: gone }, data: { ownerId: taker.id } });
      expect(await redeemTicket(ticket)).toBeNull();
      const again = await who.signIn();
      if (!again.ok) throw new Error('no sign-in');
      expect(await turnLive({ token: again.token, turn })).toEqual({ ok: true, live: false });
      expect(await ask(again.token, seat, turn)).toMatchObject({ ok: true, reason: 'no-brick' });
    });

    it('a Brick turned off is not spoken to', async () => {
      const { own, seat, token } = await talking('yusuf');
      const turn = spoken();
      const ticket = await ticketFor(token, seat, turn);
      await prisma.bot.update({ where: { id: own }, data: { enabled: false } });
      expect(await redeemTicket(ticket)).toBeNull();
      expect(await turnLive({ token, turn })).toEqual({ ok: true, live: false });
      expect(await ask(token, seat, spoken())).toMatchObject({ ok: true, reason: 'no-brick' });
    });

    it('a device turn’s id must name the device it is reserved for', async () => {
      const input = { scope: 'bot', botId: 'b', userId: 'u', clientTurnId: 'dev:one:two', contentHash: 'h', seconds: 3, adapters: [], source: 'universe-ai' };
      await expect(reserveVoiceNote({ ...input, deviceId: 'other' })).rejects.toThrow('names the device');
      await expect(reserveVoiceNote({ ...input, scope: 'guest-brick', deviceId: 'one' })).rejects.toThrow('names the device');
    });

    it('keeps the record of a turn for an hour', async () => {
      const { deviceId, seat, token } = await talking('zaid');
      await ticketFor(token, seat, spoken());
      await tidyDeviceRows(new Date(Date.now() + 59 * 60_000));
      expect(await prisma.brickDeviceTurn.count({ where: { deviceId } })).toBe(1);
      await tidyDeviceRows(new Date(Date.now() + 61 * 60_000));
      expect(await prisma.brickDeviceTurn.count({ where: { deviceId } })).toBe(0);
    });

    it('a turn asked for again is kept from then, so a ticket that is still good is never swept away', async () => {
      const { deviceId, seat, token } = await talking('lujain');
      const turn = spoken();
      const started = Date.now();
      await ticketFor(token, seat, turn);
      const late = new Date(started + 59 * 60_000 + 50_000);
      const again = await ask(token, seat, turn, {}, late);
      if (!again.ok || !('ticket' in again)) throw new Error('no ticket');
      await tidyDeviceRows(new Date(started + 60 * 60_000 + 5_000));
      expect(await redeemTicket(again.ticket, new Date(started + 60 * 60_000 + 10_000))).not.toBeNull();
      await tidyDeviceRows(new Date(late.getTime() + 61 * 60_000));
      expect(await prisma.brickDeviceTurn.count({ where: { deviceId } })).toBe(0);
    });
  });

  describe('the changing secret (check D)', () => {
    const notices = (userId: string) => prisma.userNotice.findMany({ where: { userId, kind: 'brick-device', dismissedAt: null }, select: { title: true, body: true } });
    const kinds = async (deviceId: string) => (await prisma.brickDeviceEvent.findMany({ where: { deviceId }, orderBy: { at: 'asc' } })).map((event) => event.kind);

    async function linkedOne(name: string) {
      const owner = await person(name);
      const own = await brick(owner.id);
      return { owner, own, ...(await link(owner, [own])) };
    }

    it('rotates, and keeps only digests', async () => {
      const { who, deviceId } = await linkedOne('iman');
      const [first, second] = [who.secret, who.newSecret()];
      expect(await who.send(first, second)).toMatchObject({ ok: true });
      const row = await prisma.brickDevice.findUniqueOrThrow({ where: { id: deviceId } });
      expect(row).toMatchObject({ secretDigest: digestOf(second), previousSecretDigest: digestOf(first) });
      expect(await who.send(second, who.newSecret())).toMatchObject({ ok: true });
    });

    it('a lost answer can be repeated, also twice and days later, and changes nothing', async () => {
      const { who, deviceId } = await linkedOne('jamal');
      const [first, second] = [who.secret, who.newSecret()];
      expect(await who.send(first, second)).toMatchObject({ ok: true });
      const before = await prisma.brickDevice.findUniqueOrThrow({ where: { id: deviceId } });
      expect(await who.send(first, second)).toMatchObject({ ok: true });
      expect(await who.send(first, second, '0.6.0', new Date(Date.now() + 3 * 24 * 60 * 60_000))).toMatchObject({ ok: true });
      const after = await prisma.brickDevice.findUniqueOrThrow({ where: { id: deviceId } });
      expect([after.secretDigest, after.previousSecretDigest, after.linkNumber]).toEqual([before.secretDigest, before.previousSecretDigest, before.linkNumber]);
      expect(await who.send(second, who.newSecret())).toMatchObject({ ok: true });
    });

    it('a copy used first ends the link when the real one signs in', async () => {
      const { owner, who, deviceId, linked } = await linkedOne('khalil');
      const held = who.secret;
      const copy = await who.send(held, who.newSecret());
      expect(copy).toMatchObject({ ok: true });
      expect(await who.send(held, who.newSecret())).toMatchObject({ ok: false, status: 401 });
      // Both are out: the copy's token too, the seats, and any further sign-in
      if (!copy.ok) throw new Error('unreachable');
      for (const token of [linked.token, copy.token]) expect(await deviceByToken(token)).toMatchObject({ ok: false });
      expect(await who.signIn()).toMatchObject({ ok: false, status: 401 });
      expect(await prisma.brickDeviceSeat.count({ where: { deviceId } })).toBe(0);
      expect((await listDevices(owner)).devices).toEqual([]);
      expect(await kinds(deviceId)).toEqual(['linked', 'copied']);
      expect(await notices(owner.id)).toEqual([{ title: 'A device was disconnected', body: 'Pocket Brick was disconnected. Someone may have copied it. Link it again to use it.' }]);
    });

    it('the real one first, then a copy, ends the link as well, and it can be linked again', async () => {
      const { owner, own, who, deviceId } = await linkedOne('lulwa');
      const copied = who.secret;
      expect(await who.signIn()).toMatchObject({ ok: true });
      expect(await who.send(copied, who.newSecret())).toMatchObject({ ok: false, status: 401 });
      expect(await kinds(deviceId)).toEqual(['linked', 'copied']);
      const again = await link(owner, [own], who);
      expect(await deviceByToken(again.linked.token)).toMatchObject({ ok: true, name: 'Pocket Brick' });
      // The old warning goes with the new link
      expect((await notices(owner.id)).map((notice) => notice.title)).toEqual(['A device was linked']);
    });

    it('two sign-ins at once: the same request twice is one device, two different ones end the link', async () => {
      const same = await linkedOne('majid');
      const next = same.who.newSecret();
      const both = await Promise.all([same.who.send(same.who.secret, next), same.who.send(same.who.secret, next)]);
      expect(both.map((answer) => answer.ok)).toEqual([true, true]);
      expect(await kinds(same.deviceId)).toEqual(['linked']);

      const two = await linkedOne('noura');
      const raced = await Promise.all([two.who.send(two.who.secret, two.who.newSecret()), two.who.send(two.who.secret, two.who.newSecret())]);
      expect(raced.map((answer) => answer.ok).sort()).toEqual([false, true]);
      expect(await kinds(two.deviceId)).toEqual(['linked', 'copied']);
    });

    it('a bad signature, a used challenge or a secret that does not change never ends a link', async () => {
      const { who, deviceId } = await linkedOne('omar');
      const answer = await issueChallenge(who.publicKey, null);
      if (!answer.ok) throw new Error(answer.error);
      const request = { publicKey: who.publicKey, challenge: answer.challenge, firmwareVersion: '0.6.0', secret: who.newSecret(), nextDigest: digestOf(who.newSecret()), signature: 'AAAA' };
      expect(await signIn(request)).toMatchObject({ ok: false, status: 401 });
      expect(await who.send(who.secret, who.secret)).toMatchObject({ ok: false, status: 400 });
      expect(await who.signIn()).toMatchObject({ ok: true });
      expect(await kinds(deviceId)).toEqual(['linked']);
    });
  });

  it('a stale challenge, old firmware and a malformed request are not the refusal, and change nothing', async () => {
    const owner = await person('rana');
    const { who, linked, deviceId } = await link(owner, [await brick(owner.id)]);
    const kept = async () => {
      const { secretDigest, previousSecretDigest, linkNumber, revokedAt } = await prisma.brickDevice.findUniqueOrThrow({ where: { id: deviceId } });
      return { secretDigest, previousSecretDigest, linkNumber, revokedAt };
    };
    const before = await kept();

    // A challenge already used, and one that has run out: the request itself is good
    const [held, next] = [who.secret, who.newSecret()];
    const nonce = async () => {
      const answer = await issueChallenge(who.publicKey, null);
      if (!answer.ok) throw new Error(answer.error);
      return answer.challenge;
    };
    const used = await nonce();
    expect(await who.startWith(used)).toMatchObject({ ok: false });
    expect(await who.sendWith(used, held, next)).toMatchObject({ ok: false, status: 409 });
    const late = await nonce();
    expect(await who.sendWith(late, held, next, '0.6.0', new Date(Date.now() + 3 * 60_000))).toMatchObject({ ok: false, status: 409 });
    expect(await who.startWith(used)).toMatchObject({ ok: false, status: 409 });

    expect(await who.sendWith(await nonce(), 'short', next)).toMatchObject({ ok: false, status: 400 });
    expect(await who.send(held, held)).toMatchObject({ ok: false, status: 400 });

    await prisma.brickDevice.update({ where: { id: deviceId }, data: { minFirmwareVersion: '0.7.0' } });
    expect(await who.send(held, next)).toMatchObject({ ok: false, status: 426 });

    expect(await kept()).toEqual(before);
    expect(await deviceByToken(linked.token)).toMatchObject({ ok: true });
    expect(await who.send(held, next, '0.7.0')).toMatchObject({ ok: true });
  });

  it('what a connected device shows: its name and seats, until a Brick leaves and it signs in again', async () => {
    const owner = await person('qais');
    const [first, second] = [await brick(owner.id), await brick(owner.id, 'Dot')];
    const { who, linked, deviceId } = await link(owner, [first, second]);
    const later = new Date(Date.now() + 5 * 60_000);
    expect(await deviceByToken(linked.token, later)).toMatchObject({ ok: true, name: 'Pocket Brick', linkNumber: linked.linkNumber, seats: linked.seats });
    expect((await prisma.brickDevice.findUniqueOrThrow({ where: { id: deviceId } })).lastSeenAt).toEqual(later);
    await changeDevice(owner.id, deviceId, { botIds: [second] });
    expect(await deviceByToken(linked.token)).toMatchObject({ ok: false, status: 401 });
    const again = await who.signIn();
    expect(again).toMatchObject({ ok: true, seats: [linked.seats[1]] });
  });

  it('deleting the account takes its devices with it', async () => {
    const owner = await person('huda');
    const { deviceId } = await link(owner, [await brick(owner.id)]);
    await prisma.user.delete({ where: { id: owner.id } });
    expect(await prisma.brickDevice.count({ where: { id: deviceId } })).toBe(0);
    expect(await prisma.brickDeviceToken.count({ where: { deviceId } })).toBe(0);
  });

  it('asks on the device about the name, or a code the phone shows too when its letters can’t draw the name', async () => {
    const latin = await person('yusra');
    const arabic = await person('zed');
    await prisma.user.update({ where: { id: arabic.id }, data: { name: 'خالد' } });
    for (const owner of [latin, arabic]) {
      const who = device();
      const started = await who.start();
      await approve(owner, started, [await brick(owner.id)]);
      const asked = await pairingState(started.deviceCode);
      const phone = await pairingStatus(owner, started.secret);
      if (asked.state !== 'confirm' || !phone.ok) throw new Error('not waiting for the press');
      expect(phone.shownAs).toBe(asked.owner);
      expect(asked.owner).toMatch(owner === latin ? /^yusra$/ : /^account [A-HJ-NP-Z2-9]{4}$/);
    }
    expect(nameOnDevice('  Sam ' + 'x'.repeat(50), 'p', 'u')).toHaveLength(40);
    expect(nameOnDevice(null, 'p', 'u')).toMatch(/^account /);
    expect(nameOnDevice('Zoë', 'p', 'u')).not.toBe(nameOnDevice('Zoë', 'q', 'u'));
  });

  it('a link that ran out says nothing was linked only while its record says so, and no press is taken after', async () => {
    const owner = await person('adel');
    const botId = await brick(owner.id);
    const who = device();
    const started = await who.start();
    await approve(owner, started, [botId]);
    const later = new Date(Date.now() + 11 * 60_000);

    expect(await pairingStatus(owner, started.secret, later)).toMatchObject({ ok: true, state: 'ended' });
    // Closed by that answer, so a press with an earlier clock is turned down too
    expect(await who.press(started.deviceCode)).toMatchObject({ ok: false });
    expect(await prisma.brickDevice.count({ where: { ownerId: owner.id } })).toBe(0);

    await prisma.brickDevicePairing.deleteMany({ where: { claimedById: owner.id } });
    expect(await pairingStatus(owner, started.secret, later)).toMatchObject({ ok: false, code: 'bad_code' });
  });

  it('a link that was made is still told as linked after its time', async () => {
    const owner = await person('bader');
    const who = device();
    const started = await who.start();
    await approve(owner, started, [await brick(owner.id)]);
    expect(await who.press(started.deviceCode)).toMatchObject({ ok: true, linked: true });
    expect(await pairingStatus(owner, started.secret, new Date(Date.now() + 11 * 60_000))).toMatchObject({ ok: true, state: 'linked' });
  });
});

