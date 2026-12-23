import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { digestOf, randomSecret, readPublicKey, signedBy } from './crypto';
import { deviceRefused, tooMany, type Refusal } from './errors';
import { withinLimits } from './limits';
import { seatsOf, type SeatView } from './seats';
import { CHALLENGE_LIFE_MS, FIRMWARE_MAX, LAST_SEEN_EXACT_MS, TOKEN_LIFE_MS } from './values';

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
  if (!read) return deviceRefused;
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

/** A linked device signs in again with its key: a new token for the current link number, and its seats. */
export async function signIn(
  input: { publicKey: unknown; challenge: unknown; firmwareVersion: unknown; signature: unknown; address?: string | null },
  now: Date = new Date(),
): Promise<SignedIn> {
  const read = readPublicKey(input.publicKey);
  const version = typeof input.firmwareVersion === 'string' && /^[\x21-\x7e]+$/.test(input.firmwareVersion) && input.firmwareVersion.length <= FIRMWARE_MAX ? input.firmwareVersion : null;
  if (!read || !version || typeof input.challenge !== 'string') return deviceRefused;
  if (!signedBy(read.key, 'signin', [input.challenge, read.text, version], input.signature)) return deviceRefused;
  if (!(await withinLimits([['deviceKey', read.text], ['deviceAddress', input.address]], now))) return tooMany;
  if (!(await takeChallenge(read.text, input.challenge, now))) return deviceRefused;
  await keepLastSeenToTheDay(now);

  const done = await prisma.$transaction(async (tx) => {
    const [held] = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "brick_devices" WHERE "public_key" = ${read.text} FOR UPDATE`;
    const device = held ? await tx.brickDevice.findUnique({ where: { id: held.id } }) : null;
    if (!device || device.revokedAt) return null;
    if (device.minFirmwareVersion && !atLeast(version, device.minFirmwareVersion)) return null;
    await tx.brickDevice.update({ where: { id: device.id }, data: { lastSeenAt: now, firmwareVersion: version } });
    const minted = await mintToken(tx, device.id, now);
    return { ...minted, name: device.name, seats: await seatsOf(tx, device.id, device.ownerId) };
  });
  return done ? { ok: true, ...done } : deviceRefused;
}

/** The token is good and its device is held for the rest of the transaction. Null for every other case, alike. */
async function holdByToken(tx: Tx, token: unknown, now: Date): Promise<{ deviceId: string; ownerId: string; linkNumber: number } | null> {
  if (typeof token !== 'string' || !token.startsWith(PREFIX) || token.length > 200) return null;
  const found = await tx.brickDeviceToken.findUnique({ where: { digest: digestOf(token) } });
  if (!found) return null;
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
    const row = await tx.brickDeviceSeat.findFirst({
      where: { id: seat, deviceId: held.deviceId, bot: { ownerId: held.ownerId, roomId: null, deletedAt: null, enabled: true } },
      select: { botId: true },
    });
    return row ? { ...held, botId: row.botId } : null;
  });
  return found ? { ok: true, ...found } : deviceRefused;
}

/** "Last seen" older than a week is kept to the day only. */
export async function keepLastSeenToTheDay(now: Date = new Date()): Promise<void> {
  await prisma.$executeRaw`
    UPDATE "brick_devices" SET "last_seen_at" = date_trunc('day', "last_seen_at")
    WHERE "last_seen_at" < ${new Date(now.getTime() - LAST_SEEN_EXACT_MS)} AND "last_seen_at" <> date_trunc('day', "last_seen_at")`;
}
