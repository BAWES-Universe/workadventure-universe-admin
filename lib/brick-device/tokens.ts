import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { mayLinkDevice } from './allowed';
import { digestOf, isDeviceSecret, isDigest, randomSecret, readPublicKey, sameText, SEALED_ALGORITHM, serverName, signedBy, type DeviceKey } from './crypto';
import { badRequest, deviceRefused, linkOver, notSetUp, oldFirmware, staleChallenge, tooMany, type Refusal } from './errors';
import { withinLimits } from './limits';
import { endDevice, lockDevice, lockKey, seatsOf, type SeatView } from './seats';
import { tellCopied, tellUnlinked } from './told';
import { CHALLENGE_LIFE_MS, firmwareText, LAST_SEEN_EXACT_MS, TOKEN_LIFE_MS } from './values';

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
export async function mintToken(tx: Tx, deviceId: string, now: Date): Promise<{ token: string; expiresAt: Date; linkNumber: number }> {
  const [row] = await tx.$queryRaw<{ link_number: number }[]>`SELECT "link_number" FROM "brick_devices" WHERE "id" = ${deviceId} FOR UPDATE`;
  const token = `${PREFIX}${randomSecret()}`;
  const expiresAt = new Date(now.getTime() + TOKEN_LIFE_MS);
  await tx.brickDeviceToken.deleteMany({ where: { deviceId, expiresAt: { lte: now } } });
  await tx.brickDeviceToken.create({ data: { digest: digestOf(token), deviceId, linkNumber: row.link_number, expiresAt, createdAt: now } });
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

export type SignedIn = { ok: true; token: string; expiresAt: Date; linkNumber: number; name: string; seats: SeatView[] } | Refusal;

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
 */
export async function signIn(
  input: { publicKey: unknown; challenge: unknown; firmwareVersion: unknown; secret: unknown; nextDigest: unknown; signature: unknown; address?: string | null },
  now: Date = new Date(),
): Promise<SignedIn> {
  const read = readPublicKey(input.publicKey);
  const version = firmwareText(input.firmwareVersion);
  if (!read || !version || typeof input.challenge !== 'string' || !isDeviceSecret(input.secret)) return badRequest;
  // A sealed device's link secret never changes, so it sends no next one
  if (read.algorithm === SEALED_ALGORITHM) {
    if (input.nextDigest !== '') return badRequest;
    return signInSealed(read, { challenge: input.challenge, version, secret: input.secret, signature: input.signature, address: input.address }, now);
  }
  if (!isDigest(input.nextDigest)) return badRequest;
  const given = digestOf(input.secret);
  const next = input.nextDigest;
  // A next secret that is the same one again would not change anything, and a copy would go unnoticed
  if (next === given) return badRequest;
  if (!signedBy(read, 'signin', [input.challenge, read.text, version, given, next], input.signature)) return deviceRefused;
  if (!(await withinLimits([['deviceKey', read.text], ['deviceAddress', input.address]], now))) return tooMany;
  if (!(await takeChallenge(read.text, input.challenge, now))) return staleChallenge;
  await keepLastSeenToTheDay(now);

  type Outcome =
    | { outdated: true; copied?: undefined; signedIn?: undefined }
    | { outdated?: undefined; copied: { ownerId: string; deviceId: string; name: string; linkNumber: number } }
    | { outdated?: undefined; copied?: undefined; signedIn: { token: string; expiresAt: Date; linkNumber: number; name: string; seats: SeatView[] } };
  const done = await prisma.$transaction(async (tx): Promise<Outcome | null> => {
    const found = await tx.brickDevice.findUnique({ where: { publicKey: read.text }, select: { id: true } });
    if (!found) return null;
    // One sign-in of a device at a time, so each reads the secrets the one before it left
    await lockDevice(tx, found.id);
    const device = await tx.brickDevice.findUnique({ where: { id: found.id } });
    if (!device || device.revokedAt) return null;
    // Before the secrets are touched: an old board keeps its link and what it holds, and needs an update
    if (device.minFirmwareVersion && !atLeast(version, device.minFirmwareVersion)) return { outdated: true };
    const current = sameText(given, device.secretDigest);
    const repeated = !current && !!device.previousSecretDigest && sameText(given, device.previousSecretDigest) && sameText(next, device.secretDigest);
    if (!current && !repeated) {
      const linkNumber = await endDevice(tx, device.id, device.ownerId, 'copied', now);
      return { copied: { ownerId: device.ownerId, deviceId: device.id, name: device.name, linkNumber } };
    }
    await tx.brickDevice.update({
      where: { id: device.id },
      data: { lastSeenAt: now, firmwareVersion: version, ...(current ? { secretDigest: next, previousSecretDigest: given } : {}) },
    });
    const minted = await mintToken(tx, device.id, now);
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

/**
 * A sealed device signs in with its key and its link's secret, which stays the same for the whole link. Nothing rotates,
 * so a lost answer or records put back to an earlier moment of the same link cost nothing. Only `linkOver` makes such a
 * device forget, and another link's secret changes nothing and tells nobody.
 */
async function signInSealed(
  read: DeviceKey,
  input: { challenge: string; version: string; secret: string; signature: unknown; address?: string | null },
  now: Date,
): Promise<SignedIn> {
  if (!serverName()) return notSetUp;
  const given = digestOf(input.secret);
  if (!signedBy(read, 'signin', [input.challenge, read.text, input.version, given], input.signature)) return deviceRefused;
  if (!(await withinLimits([['deviceKey', read.text], ['deviceAddress', input.address]], now))) return tooMany;
  if (!(await takeChallenge(read.text, input.challenge, now))) return staleChallenge;
  await keepLastSeenToTheDay(now);
  return prisma.$transaction(async (tx): Promise<SignedIn> => {
    // Waits for a press on this key still under way, so the device is never told "over" while its link is being made
    await lockKey(tx, read.text);
    const device = await heldByKey(tx, read.text);
    if (!device || device.revokedAt || !sameText(given, device.secretDigest)) return linkOver;
    const owner = await tx.user.findUnique({ where: { id: device.ownerId }, select: { id: true, email: true } });
    // A key taken off the list stops here; the device keeps its link
    if (!owner || !mayLinkDevice(owner, { publicKey: read.text, algorithm: read.algorithm })) return deviceRefused;
    if (device.minFirmwareVersion && !atLeast(input.version, device.minFirmwareVersion)) return oldFirmware;
    await tx.brickDevice.update({ where: { id: device.id }, data: { lastSeenAt: now, firmwareVersion: input.version } });
    const minted = await mintToken(tx, device.id, now);
    return { ok: true, ...minted, name: device.name, seats: await seatsOf(tx, device.id, device.ownerId) };
  });
}

/** This key's device record, with the device's lock held so that it is read as the change before it left it. */
async function heldByKey(tx: Tx, publicKey: string) {
  const found = await tx.brickDevice.findUnique({ where: { publicKey }, select: { id: true } });
  if (!found) return null;
  await lockDevice(tx, found.id);
  return tx.brickDevice.findUnique({ where: { id: found.id } });
}

/**
 * A sealed device says its link is over (Unlink on the device). The link ends only when the digest it sends is the
 * current link's. The answer is the same whatever Orbit holds, also for a key it has never seen.
 */
export async function bye(
  input: { publicKey: unknown; challenge: unknown; link: unknown; signature: unknown; address?: string | null },
  now: Date = new Date(),
): Promise<{ ok: true } | Refusal> {
  const read = readPublicKey(input.publicKey);
  const link = input.link;
  if (!read || read.algorithm !== SEALED_ALGORITHM || typeof input.challenge !== 'string' || !isDigest(link)) return badRequest;
  if (!serverName()) return notSetUp;
  if (!signedBy(read, 'bye', [input.challenge, read.text, link], input.signature)) return deviceRefused;
  if (!(await withinLimits([['deviceKey', read.text], ['deviceAddress', input.address]], now))) return tooMany;
  if (!(await takeChallenge(read.text, input.challenge, now))) return staleChallenge;
  const ended = await prisma.$transaction(async (tx) => {
    await lockKey(tx, read.text);
    const device = await heldByKey(tx, read.text);
    if (!device || device.revokedAt || !sameText(link, device.secretDigest)) return null;
    await endDevice(tx, device.id, device.ownerId, 'unlinked', now);
    return { ownerId: device.ownerId, deviceId: device.id, name: device.name, linkNumber: device.linkNumber };
  });
  if (ended) await tellUnlinked(ended.ownerId, ended.deviceId, ended.name, ended.linkNumber);
  return { ok: true };
}

export type DeviceNow = { ok: true; name: string; linkNumber: number; seats: SeatView[]; appsRev: number } | Refusal;

/** What a connected device shows now, asked by the gateway with the device's token. Also says it was heard from. */
export async function deviceByToken(token: unknown, now: Date = new Date()): Promise<DeviceNow> {
  const done = await prisma.$transaction(async (tx) => {
    const held = await holdByToken(tx, token, now);
    if (!held) return null;
    const { name, appsRev } = await tx.brickDevice.update({ where: { id: held.deviceId }, data: { lastSeenAt: now }, select: { name: true, appsRev: true } });
    return { name, linkNumber: held.linkNumber, seats: await seatsOf(tx, held.deviceId, held.ownerId), appsRev };
  });
  return done ? { ok: true, ...done } : deviceRefused;
}

/** The token is good and its device is held for the rest of the transaction. Null for every other case, alike. */
export async function holdByToken(tx: Tx, token: unknown, now: Date): Promise<{ deviceId: string; ownerId: string; linkNumber: number } | null> {
  if (typeof token !== 'string' || !token.startsWith(PREFIX) || token.length > 200) return null;
  const found = await tx.brickDeviceToken.findUnique({ where: { digest: digestOf(token) } });
  if (!found) return null;
  // The same order as a sign-in and a disconnect (the device's lock, then its row), so none of them waits on another both ways
  await lockDevice(tx, found.deviceId);
  await tx.$queryRaw`SELECT "id" FROM "brick_devices" WHERE "id" = ${found.deviceId} FOR UPDATE`;
  // Read after the row is held, so a disconnect that came first is seen
  const row = await tx.brickDeviceToken.findUnique({ where: { digest: found.digest }, include: { device: true } });
  if (!row || row.revokedAt || row.expiresAt <= now || row.device.revokedAt || row.linkNumber !== row.device.linkNumber) return null;
  return { deviceId: row.deviceId, ownerId: row.device.ownerId, linkNumber: row.linkNumber };
}

export async function verifyDeviceToken(token: unknown, now: Date = new Date()): Promise<{ ok: true; deviceId: string; ownerId: string; linkNumber: number } | Refusal> {
  const held = await prisma.$transaction((tx) => holdByToken(tx, token, now));
  return held ? { ok: true, ...held } : deviceRefused;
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
    const botId = await botOnSeat(tx, held, seat);
    return botId ? { ...held, botId } : null;
  });
  return found ? { ok: true, ...found } : deviceRefused;
}

/** The Brick on this seat of this device, when its owner still owns it and it is on. Null otherwise. */
export async function botOnSeat(db: Pick<Tx, 'brickDeviceSeat'>, held: { deviceId: string; ownerId: string }, seat: string): Promise<string | null> {
  const row = await db.brickDeviceSeat.findFirst({
    where: { id: seat, deviceId: held.deviceId, bot: { ownerId: held.ownerId, roomId: null, deletedAt: null, enabled: true } },
    select: { botId: true },
  });
  return row?.botId ?? null;
}

/** "Last seen" older than a week is kept to the day only. */
export async function keepLastSeenToTheDay(now: Date = new Date()): Promise<void> {
  await prisma.$executeRaw`
    UPDATE "brick_devices" SET "last_seen_at" = date_trunc('day', "last_seen_at")
    WHERE "last_seen_at" < ${new Date(now.getTime() - LAST_SEEN_EXACT_MS)} AND "last_seen_at" <> date_trunc('day', "last_seen_at")`;
}
