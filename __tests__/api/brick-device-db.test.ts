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
import { askForOk, deviceByToken, issueChallenge, resolveSeat, signIn, verifyDeviceToken } from '@/lib/brick-device/tokens';
import { changeDevice, disconnectDevice, listDevices, tidyDeviceRows } from '@/lib/brick-device/devices';
import { letIn } from '@/lib/brick-device/sessions';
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

/** One run of a device: the key pair it makes when it starts and keeps only while it runs. */
function started() {
  const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const sessionKey = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const proof = (about: string, publicKey: string) => sign('sha256', Buffer.from(signedText('session', [about, publicKey, sessionKey])), pair.privateKey).toString('base64url');
  return { sessionKey, proof };
}
type Run = ReturnType<typeof started>;

/** A device as the gateway speaks for it. */
function device() {
  const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const publicKey = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  keys.push(publicKey);
  const signed = (purpose: 'start' | 'confirm' | 'signin' | 'session', values: string[]) => sign('sha256', Buffer.from(signedText(purpose, values)), pair.privateKey).toString('base64url');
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
  const sendWith = (nonce: string, held: string, nextSecret: string, version = '0.6.0', now?: Date, run?: Run) => {
    const nextDigest = digestOf(nextSecret);
    const signature = signed('signin', [nonce, publicKey, version, digestOf(held), nextDigest, ...(run ? [run.sessionKey] : [])]);
    const session = run ? { sessionKey: run.sessionKey, sessionSignature: run.proof(nonce, publicKey) } : {};
    return signIn({ publicKey, challenge: nonce, firmwareVersion: version, secret: held, nextDigest, signature, ...session }, now);
  };
  /** One sign-in as sent, with no bookkeeping: what a copy of the storage, or a lost answer, amounts to. */
  const send = async (held: string, nextSecret: string, version = '0.6.0', now?: Date) => sendWith(await challenge(now), held, nextSecret, version, now);
  return {
    sendWith,
    signed,
    challenge,
    /** A sign-in by one run of the device, its secret kept as the board keeps it. */
    async runIn(run: Run, now?: Date) {
      pending ??= newSecret();
      const answer = await sendWith(await challenge(now), secret, pending, '0.9.22', now, run);
      if (answer.ok) [secret, pending] = [pending, null];
      return answer;
    },
    /** The press that links, by a run of the device. */
    async pressIn(run: Run, deviceCode: string) {
      const state = await pairingState(deviceCode);
      const approval = state.state === 'confirm' ? state.approval : '';
      const nextDigest = digestOf(secret);
      const signature = signed('confirm', [deviceCode, 'link', approval, nextDigest, run.sessionKey]);
      return confirmPairing({ deviceCode, answer: 'link', approval, nextDigest, signature, sessionKey: run.sessionKey, sessionSignature: run.proof(deviceCode, publicKey) });
    },
    startWith: (nonce: string) =>
      startPairing({ publicKey, algorithm: 'ES256', model: 'Test Brick', firmwareVersion: '0.6.0', challenge: nonce, signature: signed('start', [nonce, publicKey, 'Test Brick', '0.6.0']) }),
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
    expect(await resolveSeat(linked.token, linked.seats![0].seat)).toMatchObject({ ok: true, botId: second });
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
        ...Array.from({ length: 4 }, () => resolveSeat(linked.token, linked.seats![0].seat)),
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
    expect(await resolveSeat(linked.token, linked.seats![0].seat)).toMatchObject({ ok: true, botId: first });

    expect(await changeDevice(owner.id, deviceId, { botIds: [second] })).toEqual({ ok: true });
    expect(await linkNumber(deviceId)).toBe(2);
    expect(await verifyDeviceToken(linked.token)).toMatchObject({ ok: false });
    const again = await who.signIn();
    expect(again).toMatchObject({ ok: true, linkNumber: 2 });
    if (!again.ok) return;
    // A seat taken off a moment ago
    expect(await resolveSeat(again.token, linked.seats![0].seat)).toMatchObject({ ok: false });
    expect(await resolveSeat(again.token, again.seats![0].seat)).toMatchObject({ ok: true, botId: second });
  });

  it('a seat of another device gets nothing', async () => {
    const [one, two] = [await person('zain'), await person('aziz')];
    const a = await link(one, [await brick(one.id)]);
    const b = await link(two, [await brick(two.id)]);
    expect(await resolveSeat(a.linked.token, b.linked.seats![0].seat)).toMatchObject({ ok: false });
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
    expect(again.ok && again.seats!.length).toBe(1);
  });

  it('with its last Brick handed over the device stays linked and empty', async () => {
    const [owner, taker] = [await person('dalal'), await person('essa')];
    const own = await brick(owner.id);
    const { who, linked, deviceId } = await link(owner, [own]);
    await prisma.bot.update({ where: { id: own }, data: { ownerId: taker.id } });
    expect(await linkNumber(deviceId)).toBe(2);
    expect(await resolveSeat(linked.token, linked.seats![0].seat)).toMatchObject({ ok: false });
    expect(await who.signIn()).toMatchObject({ ok: true, seats: [] });
    expect((await listDevices(taker)).devices).toEqual([]);
  });

  it('disconnect stops it at once: no token works, it cannot sign in, and it can be linked again', async () => {
    const owner = await person('fajr');
    const own = await brick(owner.id);
    const { who, linked, deviceId } = await link(owner, [own]);
    expect(await disconnectDevice(owner.id, deviceId)).toEqual({ ok: true });
    expect(await verifyDeviceToken(linked.token)).toMatchObject({ ok: false });
    expect(await resolveSeat(linked.token, linked.seats![0].seat)).toMatchObject({ ok: false });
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
    expect(again).toMatchObject({ ok: true, seats: [linked.seats![1]] });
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


run('the owner’s OK after a restart, in a real database', () => {
  const before = { test: process.env.BRICK_DEVICE_TEST_ACCOUNTS, real: process.env.BRICK_DEVICE_ACCOUNTS };
  const HOUR = 60 * 60_000;
  const later = (ms: number) => new Date(Date.now() + ms);
  const other = (code: string) => String((Number(code) + 1) % 10_000).padStart(4, '0');

  afterAll(async () => {
    await prisma.brickDevicePairing.deleteMany({ where: { publicKey: { in: keys } } });
    await prisma.brickDeviceChallenge.deleteMany({ where: { publicKey: { in: keys } } });
    await prisma.userNotice.deleteMany({ where: { userId: { in: people } } });
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    process.env.BRICK_DEVICE_TEST_ACCOUNTS = before.test;
    process.env.BRICK_DEVICE_ACCOUNTS = before.real;
    await prisma.$disconnect();
  });

  /** A real account on the owner's list. */
  async function owner(name: string) {
    const made = await person(name, false);
    process.env.BRICK_DEVICE_ACCOUNTS = `${process.env.BRICK_DEVICE_ACCOUNTS ?? ''},${made.email}`;
    return made;
  }

  /** Linked by a run of the device that carried a session key, so let in by the press. */
  async function linkedRun(person: Person) {
    const who = device();
    const first = started();
    const begun = await who.start();
    await approve(person, begun, [await brick(person.id)]);
    const linked = await who.pressIn(first, begun.deviceCode);
    if (!linked.ok || !linked.linked) throw new Error('not linked');
    const { id: deviceId } = await prisma.brickDevice.findUniqueOrThrow({ where: { publicKey: who.publicKey } });
    return { who, first, linked, deviceId };
  }

  /** The same device after a restart: a new session key, waiting. */
  async function restarted(who: ReturnType<typeof device>, now?: Date) {
    const run = started();
    const entry = await who.runIn(run, now);
    if (!entry.ok) throw new Error(entry.error);
    return { run, entry };
  }

  const ask = async (token: string, now?: Date) => {
    const asked = await askForOk(token, null, now);
    if (!asked.ok || asked.open) throw new Error('nothing asked');
    return asked;
  };
  const pushes = (userId: string) => prisma.userNotice.findMany({ where: { userId, dedupeKey: { startsWith: 'asking:' }, dismissedAt: null } });

  it('the press that links lets that run in; after a restart it waits, and nothing of the owner’s is sent (S1)', async () => {
    const me = await owner('noor');
    const { who, linked } = await linkedRun(me);
    expect(linked).toMatchObject({ name: 'Pocket Brick' });
    expect(linked.waiting).toBeUndefined();
    const { entry } = await restarted(who);
    expect(entry).toMatchObject({ ok: true, waiting: true });
    expect(Object.keys(entry).sort()).toEqual(['expiresAt', 'linkNumber', 'ok', 'token', 'waiting']);
    const now = await deviceByToken(entry.token);
    expect(now).toEqual({ ok: true, waiting: true, asking: false, linkNumber: 1 });
    expect(await verifyDeviceToken(entry.token)).toMatchObject({ ok: false, status: 423, code: 'waiting' });
    expect(await resolveSeat(entry.token, linked.seats![0].seat)).toMatchObject({ ok: false, status: 423 });
    // Nobody is told anything until the device asks
    expect(await pushes(me.id)).toHaveLength(0);
  });

  it('the four digits typed by the owner let that run in, and one message is sent for one request (S3, S7)', async () => {
    const me = await owner('omar');
    const { who, deviceId } = await linkedRun(me);
    const { entry } = await restarted(who);
    const asked = await ask(entry.token);
    expect(asked.code).toMatch(/^\d{4}$/);
    expect(asked.expiresIn).toBe(600);
    expect((await listDevices(me)).devices[0].asking).toBe(true);
    expect(await deviceByToken(entry.token)).toMatchObject({ waiting: true, asking: true });
    // Asked again: new digits for the same request, no second message, no longer life
    const again = await ask(entry.token, later(60_000));
    expect(again.expiresIn).toBeLessThanOrEqual(540);
    expect(await pushes(me.id)).toHaveLength(1);
    // Only digests are kept
    expect(JSON.stringify(await prisma.brickDeviceSession.findMany({ where: { deviceId } }))).not.toContain(`"${again.code}"`);

    expect(await letIn(me, deviceId, again.code)).toEqual({ ok: true });
    expect(await deviceByToken(entry.token)).toMatchObject({ ok: true, name: 'Pocket Brick' });
    expect(await verifyDeviceToken(entry.token)).toMatchObject({ ok: true, deviceId });
    expect(await pushes(me.id)).toHaveLength(0);
  });

  it('wrong digits let nothing in, and five of them end the request (S3)', async () => {
    const me = await owner('rana');
    const { who, deviceId } = await linkedRun(me);
    const { entry } = await restarted(who);
    const asked = await ask(entry.token);
    for (let i = 0; i < 5; i++) expect(await letIn(me, deviceId, other(asked.code))).toMatchObject({ ok: false, code: 'bad_code' });
    expect(await letIn(me, deviceId, asked.code)).toMatchObject({ ok: false, code: 'bad_code' });
    expect(await deviceByToken(entry.token)).toMatchObject({ waiting: true, asking: false });
  });

  it('a request ends after ten minutes, and nobody else can answer it (S3)', async () => {
    const [me, someone] = [await owner('sami'), await owner('tala')];
    const { who, deviceId } = await linkedRun(me);
    const { entry } = await restarted(who);
    const asked = await ask(entry.token);
    expect(await letIn(someone, deviceId, asked.code)).toMatchObject({ ok: false, code: 'bad_code' });
    expect(await letIn(me, deviceId, asked.code, later(11 * 60_000))).toMatchObject({ ok: false, code: 'bad_code' });
    expect(await deviceByToken(entry.token)).toMatchObject({ waiting: true });
  });

  it('the OK is for the run that asked: a copy with the stored key and its own session key gets nothing (S2)', async () => {
    const me = await owner('walid');
    const { who, deviceId } = await linkedRun(me);
    const { run, entry } = await restarted(who);
    const asked = await ask(entry.token);
    await letIn(me, deviceId, asked.code);
    // Signing in again after sleep keeps the same session key, and stays let in
    const slept = await who.runIn(run, later(2 * HOUR));
    expect(slept).toMatchObject({ ok: true, name: 'Pocket Brick' });
    // The session key is proven, not only named
    const forged = started();
    const nonce = await who.challenge();
    const nextDigest = digestOf(who.newSecret());
    const signature = who.signed('signin', [nonce, who.publicKey, '0.9.22', digestOf(who.secret), nextDigest, run.sessionKey]);
    const unproven = { publicKey: who.publicKey, challenge: nonce, firmwareVersion: '0.9.22', secret: who.secret, nextDigest, signature, sessionKey: run.sessionKey, sessionSignature: forged.proof(nonce, who.publicKey) };
    expect(await signIn(unproven)).toMatchObject({ ok: false, status: 401 });
    // Another session key waits
    expect(await who.runIn(forged)).toMatchObject({ ok: true, waiting: true });
  });

  it('the stored key cannot stand in for the session key', async () => {
    const me = await owner('yara');
    const { who } = await linkedRun(me);
    const nonce = await who.challenge();
    const nextDigest = digestOf(who.newSecret());
    const values = [nonce, who.publicKey, '0.9.22', digestOf(who.secret), nextDigest, who.publicKey];
    const input = { publicKey: who.publicKey, challenge: nonce, firmwareVersion: '0.9.22', secret: who.secret, nextDigest, signature: who.signed('signin', values), sessionKey: who.publicKey };
    expect(await signIn({ ...input, sessionSignature: who.signed('session', [nonce, who.publicKey, who.publicKey]) })).toMatchObject({ ok: false, status: 401 });
    // Half of the pair is none
    expect(await signIn(input)).toMatchObject({ ok: false, status: 401 });
  });

  it('the OK ends after a day, on a disconnect and when a Brick is taken off (S4)', async () => {
    const me = await owner('zain');
    const { who, first, linked, deviceId } = await linkedRun(me);
    // A token made while it was let in stops with the OK, not with its own hour
    const inTime = await who.runIn(first, later(23 * HOUR + 30 * 60_000));
    expect(inTime).toMatchObject({ ok: true, name: 'Pocket Brick' });
    if (!inTime.ok) return;
    expect(await verifyDeviceToken(inTime.token, later(23 * HOUR + 40 * 60_000))).toMatchObject({ ok: true });
    expect(await verifyDeviceToken(inTime.token, later(24 * HOUR + 60_000))).toMatchObject({ ok: false, status: 423 });
    expect(await who.runIn(first, later(25 * HOUR))).toMatchObject({ ok: true, waiting: true });
    expect(linked.seats).toHaveLength(1);

    const second = await brick(me.id, 'Dot');
    const bots = (await listDevices(me)).devices[0].botIds;
    await changeDevice(me.id, deviceId, { botIds: [...bots, second] });
    const { run, entry } = await restarted(who);
    await letIn(me, deviceId, (await ask(entry.token)).code);
    await changeDevice(me.id, deviceId, { botIds: [second] });
    expect(await who.runIn(run)).toMatchObject({ ok: true, waiting: true });
    await disconnectDevice(me.id, deviceId);
    expect(await prisma.brickDeviceSession.count({ where: { deviceId } })).toBe(0);
    expect(await who.runIn(run)).toMatchObject({ ok: false, status: 401 });
  });

  /** A second device with a copy of what the first one stores: its key and its secret as they are now. */
  async function copyOf(who: ReturnType<typeof device>) {
    const run = started();
    const entry = await who.sendWith(await who.challenge(), who.secret, who.newSecret(), '0.9.22', undefined, run);
    if (!entry.ok) throw new Error(entry.error);
    return { run, entry };
  }
  const copied = (userId: string) => prisma.userNotice.count({ where: { userId, dedupeKey: { startsWith: 'copied:' } } });

  it('a copy that signs in and asks ends no open session, and the owner is told when the secrets part (S5)', async () => {
    const me = await owner('lama');
    const { who, first, linked, deviceId } = await linkedRun(me);
    const copy = await copyOf(who);
    expect(copy.entry).toMatchObject({ waiting: true });
    await ask(copy.entry.token);
    expect(await verifyDeviceToken(linked.token)).toMatchObject({ ok: true, deviceId });
    expect(await deviceByToken(linked.token)).toMatchObject({ ok: true, name: 'Pocket Brick' });
    expect(await resolveSeat(linked.token, linked.seats![0].seat)).toMatchObject({ ok: true });
    expect(await copied(me.id)).toBe(0);
    // The copy moved the secret on: the real device's next sign-in ends the link for both, and says why
    expect(await who.runIn(first)).toMatchObject({ ok: false, status: 401 });
    expect(await copied(me.id)).toBe(1);
    expect(await deviceByToken(copy.entry.token)).toMatchObject({ ok: false, status: 401 });
    expect(await deviceByToken(linked.token)).toMatchObject({ ok: false, status: 401 });
  });

  it('a copy that signed in first cannot lock the real device out without the owner being told (S5)', async () => {
    const me = await owner('mona');
    const { who, deviceId } = await linkedRun(me);
    const copy = await copyOf(who);
    await ask(copy.entry.token);
    // The real device restarts: its secret is behind
    expect(await who.runIn(started())).toMatchObject({ ok: false, status: 401 });
    expect(await copied(me.id)).toBe(1);
    expect((await prisma.brickDevice.findUniqueOrThrow({ where: { id: deviceId } })).revokedAt).not.toBeNull();
    expect(await deviceByToken(copy.entry.token)).toMatchObject({ ok: false, status: 401 });
  });

  it('one session per link: a second request ends the first only when it is let in, with no alarm about it (S5)', async () => {
    const me = await owner('asma');
    const { who, linked, deviceId } = await linkedRun(me);
    const notices = () => prisma.userNotice.count({ where: { userId: me.id, dismissedAt: null } });
    const { entry } = await restarted(who);
    const before = await notices();
    const asked = await ask(entry.token);
    expect(await verifyDeviceToken(linked.token)).toMatchObject({ ok: true });
    await letIn(me, deviceId, asked.code);
    expect(await verifyDeviceToken(linked.token)).toMatchObject({ ok: false, status: 423 });
    expect(await verifyDeviceToken(entry.token)).toMatchObject({ ok: true });
    // The message that asked is cleared by the answer, and nothing takes its place
    expect(await notices()).toBe(before);
  });

  it('says it started again after a restart, and that it needs the OK when the same run asks after a day', async () => {
    const me = await owner('rima');
    const { who, deviceId } = await linkedRun(me);
    const title = async () => (await pushes(me.id))[0]?.title;
    const { run, entry } = await restarted(who);
    await ask(entry.token);
    expect(await title()).toBe('Pocket Brick started again');
    expect(await letIn(me, deviceId, (await ask(entry.token)).code)).toEqual({ ok: true });
    const nextDay = await who.runIn(run, later(25 * HOUR));
    if (!nextDay.ok) throw new Error(nextDay.error);
    await ask(nextDay.token, later(25 * HOUR));
    expect(await title()).toBe('Pocket Brick needs your OK');
  });

  it('a device may ask only so often (S7)', async () => {
    const me = await owner('basma');
    const { who } = await linkedRun(me);
    const { entry } = await restarted(who);
    for (let i = 0; i < 10; i++) await ask(entry.token);
    expect(await askForOk(entry.token, null)).toMatchObject({ ok: false, status: 429 });
  });

  it('a real account cannot link with a device that carries no session key (S9)', async () => {
    const me = await owner('dalal');
    const who = device();
    const begun = await who.start();
    await approve(me, begun, [await brick(me.id)]);
    expect(await who.press(begun.deviceCode)).toMatchObject({ ok: false, status: 426 });
    expect(await devicesOf(me.id)).toBe(0);
    // Refused at the press, not spent: the same pick is taken from a device that does
    expect(await who.pressIn(started(), begun.deviceCode)).toMatchObject({ ok: true, linked: true, name: 'Pocket Brick' });
  });

  it('nor sign in without one: nothing is read or changed, and the link stays (S9)', async () => {
    const me = await owner('ghada');
    const { who, first, deviceId } = await linkedRun(me);
    const secretsNow = async () => prisma.brickDevice.findUniqueOrThrow({ where: { id: deviceId }, select: { secretDigest: true, previousSecretDigest: true, lastSeenAt: true, revokedAt: true } });
    const before = await secretsNow();
    expect(await who.signIn()).toMatchObject({ ok: false, status: 426 });
    // Whatever the record says, an account off the test list needs it. A wrong secret says nothing either way
    await prisma.brickDevice.update({ where: { id: deviceId }, data: { needsOk: false } });
    expect(await who.send(who.newSecret(), who.newSecret())).toMatchObject({ ok: false, status: 426 });
    expect(await secretsNow()).toEqual(before);
    expect(await copied(me.id)).toBe(0);
    expect(await who.runIn(first)).toMatchObject({ ok: true, name: 'Pocket Brick' });
  });

  it('a test account’s device without a session key works as before; once it carries one it needs the OK (S9)', async () => {
    const me = await person('farid');
    const { who } = await link(me, [await brick(me.id)]);
    expect(await who.signIn()).toMatchObject({ ok: true, name: 'Pocket Brick' });
    expect(await who.runIn(started())).toMatchObject({ ok: true, waiting: true });
    expect(await who.signIn()).toMatchObject({ ok: false, status: 426 });
  });

  it('an account on neither list can neither link nor let a device in (S9)', async () => {
    const me = await owner('hind');
    const { who, deviceId } = await linkedRun(me);
    const { entry } = await restarted(who);
    const asked = await ask(entry.token);
    const listed = process.env.BRICK_DEVICE_ACCOUNTS;
    process.env.BRICK_DEVICE_ACCOUNTS = '';
    expect(await letIn(me, deviceId, asked.code)).toMatchObject({ ok: false, code: 'not_allowed' });
    expect(await askForOk(entry.token, null)).toMatchObject({ ok: false, status: 423 });
    process.env.BRICK_DEVICE_ACCOUNTS = listed;
  });

  it('old sessions are cleared by the sweep', async () => {
    const me = await owner('jana');
    const { deviceId } = await linkedRun(me);
    await tidyDeviceRows(later(25 * HOUR));
    expect(await prisma.brickDeviceSession.count({ where: { deviceId } })).toBe(0);
  });
});
