import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { mayLinkDevice } from './allowed';
import { digestOf, isDeviceSecret, isDigest, randomSecret, readPublicKey, sameText, signedBy } from './crypto';
import { badRequest, deviceRefused, notOpen, oldFirmware, staleChallenge, tooMany, type Refusal } from './errors';
import { withinLimits } from './limits';
import { OK_QUESTION } from './ok-question';
import { endDevice, lockDevice, seatsOf, type SeatView } from './seats';
import { codeDigestOf, isOpen, needsOk, readSessionKey } from './sessions';
import { tellAsking, tellCopied } from './told';
import { CHALLENGE_LIFE_MS, FIRMWARE_MAX, LAST_SEEN_EXACT_MS, PAIRING_LIFE_MS, TOKEN_LIFE_MS } from './values';

/**
 * The key a linked device holds (contract parts 5 and 6). It grants nothing by itself: Orbit keeps its digest, and when
 * it is used the owner, the Bricks and the link number are read from Orbit's own records. It ends after an hour, on a
 * disconnect, and whenever the device's link number goes up. Every refusal is the same answer.
 */
const PREFIX = 'bdt_';
type Tx = Prisma.TransactionClient;

/** A challenge for this key to sign, good once. */
export async function issueChallenge(publicKey: unknown, address: string | null | undefined, now: Date = new Date()): Promise<{ ok: true; challenge: string; expiresAt: Date } | Refusal> {
  const read = readPublicKey(publicKey);
  if (!read) return badRequest;
  if (!(await withinLimits([['deviceKey', read.text], ['deviceAddress', address]], now))) return tooMany;
  await prisma.brickDeviceChallenge.deleteMany({ where: { expiresAt: { lte: now } } });
  const challenge = randomSecret();
  const expiresAt = new Date(now.getTime() + CHALLENGE_LIFE_MS);
  await prisma.brickDeviceChallenge.create({ data: { digest: digestOf(challenge), publicKey: read.text, expiresAt } });
  return { ok: true, challenge, expiresAt };
}

/** Uses a challenge up. False when it was never given to this key, has run out, or was used. */
export async function takeChallenge(publicKey: string, challenge: string, now: Date = new Date()): Promise<boolean> {
  const { count } = await prisma.brickDeviceChallenge.deleteMany({ where: { digest: digestOf(challenge), publicKey, expiresAt: { gt: now } } });
  return count === 1;
}

/** Makes a key under the device's current link number, in the caller's transaction, which holds the device's row. */
export async function mintToken(tx: Tx, deviceId: string, now: Date, sessionKeyDigest: string | null = null): Promise<{ token: string; expiresAt: Date; linkNumber: number }> {
  const [row] = await tx.$queryRaw<{ link_number: number }[]>`SELECT "link_number" FROM "brick_devices" WHERE "id" = ${deviceId} FOR UPDATE`;
  const token = `${PREFIX}${randomSecret()}`;
  const expiresAt = new Date(now.getTime() + TOKEN_LIFE_MS);
  await tx.brickDeviceToken.deleteMany({ where: { deviceId, expiresAt: { lte: now } } });
  await tx.brickDeviceToken.create({ data: { digest: digestOf(token), deviceId, linkNumber: row.link_number, sessionKeyDigest, expiresAt, createdAt: now } });
  return { token, expiresAt, linkNumber: row.link_number };
}

/** Whether firmware `have` is at least `lowest` (numbers separated by dots; anything else counts as 0). */
export function atLeast(have: string, lowest: string): boolean {
  const parts = (version: string) => version.split('.').map((part) => Number.parseInt(part, 10) || 0);
  const a = parts(have);
  const b = parts(lowest);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
}

/**
 * A token and, when the link is open, what the device may show. While it waits for its owner's OK the token opens
 * nothing but the request for that OK, and nothing of the owner's is sent.
 */
export type Entry = { token: string; expiresAt: Date; linkNumber: number; waiting?: true; name?: string; seats?: SeatView[] };
export type SignedIn = ({ ok: true } & Entry) | Refusal;

/**
 * A linked device signs in again with its key and its changing secret: a new token for the current link number, and its
 * seats. It sends the secret and the digest of the next one, which it has already stored.
 *
 *  the current secret                                → rotate, and give a token
 *  the one before, with the same next digest as then → the answer was lost: the same result, nothing changes
 *  anything else, with a good signature              → two holders of one key: the link ends and the owner is told
 *
 * The second line has no time limit: only the maker of that next secret can send it, and an honest board may be off for
 * days. A bad signature or a used challenge never ends a link.
 *
 * With a session key (sessions.ts) both keys sign, and the link needs the owner's OK from then on. A link that needs it
 * and signs in without one is told to update, before its secrets are read: nothing changes and the link stays.
 */
export async function signIn(
  input: { publicKey: unknown; challenge: unknown; firmwareVersion: unknown; secret: unknown; nextDigest: unknown; signature: unknown; sessionKey?: unknown; sessionSignature?: unknown; address?: string | null },
  now: Date = new Date(),
): Promise<SignedIn> {
  const read = readPublicKey(input.publicKey);
  const version = typeof input.firmwareVersion === 'string' && /^[\x21-\x7e]+$/.test(input.firmwareVersion) && input.firmwareVersion.length <= FIRMWARE_MAX ? input.firmwareVersion : null;
  if (!read || !version || typeof input.challenge !== 'string' || !isDeviceSecret(input.secret) || !isDigest(input.nextDigest)) return badRequest;
  const given = digestOf(input.secret);
  const next = input.nextDigest;
  // A next secret that is the same one again would not change anything, and a copy would go unnoticed
  if (next === given) return badRequest;
  const session = readSessionKey(read.text, input.challenge, input.sessionKey, input.sessionSignature);
  if (session === false) return deviceRefused;
  const signedValues = [input.challenge, read.text, version, given, next, ...(session ? [session.text] : [])];
  if (!signedBy(read.key, 'signin', signedValues, input.signature)) return deviceRefused;
  if (!(await withinLimits([['deviceKey', read.text], ['deviceAddress', input.address]], now))) return tooMany;
  if (!(await takeChallenge(read.text, input.challenge, now))) return staleChallenge;
  await keepLastSeenToTheDay(now);

  type Outcome =
    | { outdated: true; copied?: undefined; signedIn?: undefined }
    | { outdated?: undefined; copied: { ownerId: string; deviceId: string; name: string; linkNumber: number } }
    | { outdated?: undefined; copied?: undefined; signedIn: Entry };
  const done = await prisma.$transaction(async (tx): Promise<Outcome | null> => {
    const found = await tx.brickDevice.findUnique({ where: { publicKey: read.text }, select: { id: true } });
    if (!found) return null;
    // One sign-in of a device at a time, so each reads the secrets the one before it left
    await lockDevice(tx, found.id);
    const device = await tx.brickDevice.findUnique({ where: { id: found.id } });
    if (!device || device.revokedAt) return null;
    // Before the secrets are touched: an old board keeps its link and what it holds, and needs an update
    if (device.minFirmwareVersion && !atLeast(version, device.minFirmwareVersion)) return { outdated: true };
    const owner = await tx.user.findUniqueOrThrow({ where: { id: device.ownerId }, select: { id: true, email: true } });
    // Not only made to wait: a board that asks for no OK, an older one or an altered one, gets nothing at all
    if (!session && needsOk(device, owner)) return { outdated: true };
    const current = sameText(given, device.secretDigest);
    const repeated = !current && !!device.previousSecretDigest && sameText(given, device.previousSecretDigest) && sameText(next, device.secretDigest);
    if (!current && !repeated) {
      const linkNumber = await endDevice(tx, device.id, device.ownerId, 'copied', now);
      return { copied: { ownerId: device.ownerId, deviceId: device.id, name: device.name, linkNumber } };
    }
    await tx.brickDevice.update({
      where: { id: device.id },
      data: { lastSeenAt: now, firmwareVersion: version, ...(current ? { secretDigest: next, previousSecretDigest: given } : {}), ...(session ? { needsOk: true } : {}) },
    });
    const minted = await mintToken(tx, device.id, now, session?.digest);
    const open = !needsOk({ needsOk: device.needsOk || !!session }, owner) || (await isOpen(tx, device, session?.digest ?? null, now));
    if (!open) return { signedIn: { ...minted, waiting: true } };
    return { signedIn: { ...minted, name: device.name, seats: await seatsOf(tx, device.id, device.ownerId) } };
  });
  if (!done) return deviceRefused;
  if (done.outdated) return oldFirmware;
  if (done.copied) {
    await tellCopied(done.copied.ownerId, done.copied.deviceId, done.copied.name, done.copied.linkNumber);
    return deviceRefused;
  }
  return { ok: true, ...done.signedIn };
}

export type DeviceNow = { ok: true; linkNumber: number; name?: string; seats?: SeatView[]; waiting?: true; asking?: boolean } | Refusal;

/**
 * What a connected device shows now, asked by the gateway with the device's token. Also says it was heard from. While
 * it waits for its owner's OK the answer says only that, and whether a request is still pending.
 */
export async function deviceByToken(token: unknown, now: Date = new Date()): Promise<DeviceNow> {
  const done = await prisma.$transaction(async (tx) => {
    const held = await holdByToken(tx, token, now);
    if (!held) return null;
    const { name } = await tx.brickDevice.update({ where: { id: held.deviceId }, data: { lastSeenAt: now }, select: { name: true } });
    if (!held.open) {
      const pending = held.sessionKeyDigest
        ? await tx.brickDeviceSession.count({ where: { deviceId: held.deviceId, keyDigest: held.sessionKeyDigest, linkNumber: held.linkNumber, state: 'asking', expiresAt: { gt: now } } })
        : 0;
      return { waiting: true as const, asking: pending > 0, linkNumber: held.linkNumber };
    }
    return { name, linkNumber: held.linkNumber, seats: await seatsOf(tx, held.deviceId, held.ownerId) };
  });
  return done ? { ok: true, ...done } : deviceRefused;
}

interface Held {
  deviceId: string;
  ownerId: string;
  linkNumber: number;
  /** Whether it may use what is its owner's: no OK needed, or this session has it. */
  open: boolean;
  sessionKeyDigest: string | null;
  owner: { id: string; email: string | null };
}

/** The token is good and its device is held for the rest of the transaction. Null for every other case, alike. */
async function holdByToken(tx: Tx, token: unknown, now: Date): Promise<Held | null> {
  if (typeof token !== 'string' || !token.startsWith(PREFIX) || token.length > 200) return null;
  const found = await tx.brickDeviceToken.findUnique({ where: { digest: digestOf(token) } });
  if (!found) return null;
  // The same order as a sign-in and a disconnect (the device's lock, then its row), so none of them waits on another both ways
  await lockDevice(tx, found.deviceId);
  await tx.$queryRaw`SELECT "id" FROM "brick_devices" WHERE "id" = ${found.deviceId} FOR UPDATE`;
  // Read after the row is held, so a disconnect that came first is seen
  const row = await tx.brickDeviceToken.findUnique({ where: { digest: found.digest }, include: { device: { include: { owner: { select: { id: true, email: true } } } } } });
  if (!row || row.revokedAt || row.expiresAt <= now || row.device.revokedAt || row.linkNumber !== row.device.linkNumber) return null;
  const { device, sessionKeyDigest } = row;
  const open = !needsOk(device, device.owner) || (await isOpen(tx, device, sessionKeyDigest, now));
  return { deviceId: row.deviceId, ownerId: device.ownerId, linkNumber: row.linkNumber, open, sessionKeyDigest, owner: device.owner };
}

/** For whatever a device does with what is its owner's: refused as `notOpen` while it waits for the OK. */
export async function verifyDeviceToken(token: unknown, now: Date = new Date()): Promise<{ ok: true; deviceId: string; ownerId: string; linkNumber: number } | Refusal> {
  const held = await prisma.$transaction((tx) => holdByToken(tx, token, now));
  if (!held) return deviceRefused;
  return held.open ? { ok: true, deviceId: held.deviceId, ownerId: held.ownerId, linkNumber: held.linkNumber } : notOpen;
}

export type Asked = { ok: true; open: true } | { ok: true; open: false; code: string; expiresIn: number } | Refusal;

/**
 * A waiting device asks for its owner's OK: four digits for its screen, and one message to the owner's phone. Asked
 * again while that request is pending it gets new digits for the same request: no second message, no longer life.
 */
export async function askForOk(token: unknown, address: string | null | undefined, now: Date = new Date()): Promise<Asked> {
  if (!(await withinLimits([['deviceAddress', address]], now))) return tooMany;
  const first = await prisma.$transaction((tx) => holdByToken(tx, token, now));
  if (!first) return deviceRefused;
  if (!(await withinLimits([['ask', first.deviceId]], now))) return tooMany;
  const done = await prisma.$transaction(async (tx) => {
    const held = await holdByToken(tx, token, now);
    if (!held) return deviceRefused;
    if (held.open) return { ok: true as const, open: true as const };
    // A token from a sign-in without a session key can never be let in, and neither can an account that is on no list
    const keyDigest = held.sessionKeyDigest;
    if (!keyDigest || !mayLinkDevice(held.owner)) return notOpen;
    const { deviceId, linkNumber } = held;
    const rows = await tx.brickDeviceSession.findMany({ where: { deviceId, linkNumber, state: 'asking', expiresAt: { gt: now } } });
    const pending = rows.find((row) => row.keyDigest === keyDigest);
    // Digits no other pending request of this device has, so what the owner types names one of them
    const taken = new Set(rows.filter((row) => row !== pending).map((row) => row.codeDigest));
    let code = OK_QUESTION.make();
    while (taken.has(codeDigestOf(deviceId, code))) code = OK_QUESTION.make();
    const codeDigest = codeDigestOf(deviceId, code);
    const expiresAt = pending?.expiresAt ?? new Date(now.getTime() + PAIRING_LIFE_MS);
    if (pending) await tx.brickDeviceSession.update({ where: { id: pending.id }, data: { codeDigest } });
    else {
      const fields = { linkNumber, state: 'asking', codeDigest, wrongTries: 0, createdAt: now, expiresAt };
      await tx.brickDeviceSession.upsert({ where: { deviceId_keyDigest: { deviceId, keyDigest } }, create: { deviceId, keyDigest, ...fields }, update: fields });
    }
    const { name, letInKeyDigest } = await tx.brickDevice.findUniqueOrThrow({ where: { id: deviceId }, select: { name: true, letInKeyDigest: true } });
    // The run that was let in before, asking again, did not restart
    const restarted = letInKeyDigest !== keyDigest;
    return { ok: true as const, open: false as const, code, expiresIn: Math.max(1, Math.ceil((expiresAt.getTime() - now.getTime()) / 1000)), tell: pending ? null : { ownerId: held.ownerId, deviceId, name, restarted } };
  });
  if (!done.ok || done.open) return done;
  const { tell, ...asked } = done;
  if (tell) await tellAsking(tell.ownerId, tell.deviceId, tell.name, tell.restarted, now);
  return asked;
}

/**
 * The Brick behind a seat, checked on every use (contract part 13): the seat is this device's, its owner still owns the
 * Brick, and the Brick is on. The device never names a Brick.
 */
export async function resolveSeat(token: unknown, seat: unknown, now: Date = new Date()): Promise<{ ok: true; deviceId: string; ownerId: string; botId: string; linkNumber: number } | Refusal> {
  if (typeof seat !== 'string' || seat.length > 64) return deviceRefused;
  const found = await prisma.$transaction(async (tx) => {
    const held = await holdByToken(tx, token, now);
    if (!held) return null;
    if (!held.open) return 'waiting' as const;
    const row = await tx.brickDeviceSeat.findFirst({
      where: { id: seat, deviceId: held.deviceId, bot: { ownerId: held.ownerId, roomId: null, deletedAt: null, enabled: true } },
      select: { botId: true },
    });
    return row ? { deviceId: held.deviceId, ownerId: held.ownerId, linkNumber: held.linkNumber, botId: row.botId } : null;
  });
  if (found === 'waiting') return notOpen;
  return found ? { ok: true, ...found } : deviceRefused;
}

/** "Last seen" older than a week is kept to the day only. */
export async function keepLastSeenToTheDay(now: Date = new Date()): Promise<void> {
  await prisma.$executeRaw`
    UPDATE "brick_devices" SET "last_seen_at" = date_trunc('day', "last_seen_at")
    WHERE "last_seen_at" < ${new Date(now.getTime() - LAST_SEEN_EXACT_MS)} AND "last_seen_at" <> date_trunc('day', "last_seen_at")`;
}
