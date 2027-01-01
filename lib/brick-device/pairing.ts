import type { BrickDevicePairing, Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { PLAY_URL } from '@/lib/play-origin';
import { mayLinkDevice, someSealedKeyListed } from './allowed';
import { ALGORITHM, digestOf, isDigest, randomDigits, randomSecret, readPublicKey, sameText, SEALED_ALGORITHM, serverName, signedBy } from './crypto';
import { badCode, badRequest, deviceRefused, notAllowed, notSetUp, staleChallenge, tooMany, type Refusal } from './errors';
import { withinLimits } from './limits';
import { endDevice, holdOwnBricks, lockDevice, lockKey, seatsOf, type SeatView } from './seats';
import { clearLinkedNotice, tellLinked, tellMoved } from './told';
import { mintToken, takeChallenge } from './tokens';
import { firmwareText, MAX_WRONG_TRIES, MODEL_MAX, PAIRING_LIFE_MS, POLL_SECONDS } from './values';

/**
 * Linking a device (device link contract v2.2, part 4; a device grant as in RFC 8628, with a key made on the device).
 *
 *  open ──right digits──▶ claimed ──owner picks Bricks──▶ approved ──press on the device──▶ linked
 *    └─ five wrong tries: ended                             └─ No on the device: refused
 *
 * Every row ends by itself after ten minutes.
 */

/** A person, as far as linking cares. */
export interface Linker {
  id: string;
  email: string | null;
  /** The person's address on the network, for the limits. */
  address?: string | null;
}

/** The link the device shows as a QR code. The secret sits after the #, so no server ever sees it in an address. */
export const linkFor = (secret: string): string => `${PLAY_URL.replace(/\/$/, '')}/#device=${secret}`;

const plain = (value: unknown, max: number): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  // Printable ASCII only: these come from the device and are shown to its owner
  return trimmed.length > 0 && trimmed.length <= max && /^[\x20-\x7e]+$/.test(trimmed) ? trimmed : null;
};

/** Ended links are removed; asked whenever a new one is made. */
export async function forgetOldPairings(now: Date = new Date()): Promise<void> {
  await prisma.brickDevicePairing.deleteMany({ where: { expiresAt: { lte: now } } });
}

export interface Started {
  ok: true;
  deviceCode: string;
  secret: string;
  code: string;
  link: string;
  expiresAt: Date;
  interval: number;
}

/** The device starts: signed with its key, over a challenge Orbit just gave that key. */
export async function startPairing(
  input: { publicKey: unknown; algorithm: unknown; model: unknown; firmwareVersion: unknown; challenge: unknown; signature: unknown; address?: string | null },
  now: Date = new Date(),
): Promise<Started | Refusal> {
  const read = readPublicKey(input.publicKey);
  const model = plain(input.model, MODEL_MAX);
  const firmwareVersion = firmwareText(input.firmwareVersion);
  if (!read || input.algorithm !== read.algorithm || !model || !firmwareVersion || typeof input.challenge !== 'string') return badRequest;
  if (read.algorithm === SEALED_ALGORITHM && !serverName()) return notSetUp;
  if (!signedBy(read, 'start', [input.challenge, read.text, model, firmwareVersion], input.signature)) return deviceRefused;
  if (!(await withinLimits([['start', read.text], ['deviceAddress', input.address]], now))) return tooMany;
  if (!(await takeChallenge(read.text, input.challenge, now))) return staleChallenge;
  await forgetOldPairings(now);

  const deviceCode = randomSecret();
  const secret = randomSecret();
  const code = randomDigits();
  const expiresAt = new Date(now.getTime() + PAIRING_LIFE_MS);
  const made = await prisma.$transaction(async (tx) => {
    await lockKey(tx, read.text);
    // A key that is linked now signs in; it does not link again until its owner has disconnected it. A sealed one may:
    // a device that was wiped holds no link to sign in with, and the old one stays until the press on it
    if (read.algorithm === ALGORITHM && (await tx.brickDevice.count({ where: { publicKey: read.text, revokedAt: null } })) > 0) return false;
    // A second start ends the first
    await tx.brickDevicePairing.deleteMany({ where: { publicKey: read.text } });
    await tx.brickDevicePairing.create({
      data: {
        secretDigest: digestOf(secret),
        codeDigest: digestOf(`${secret}:${code}`),
        deviceCodeDigest: digestOf(deviceCode),
        publicKey: read.text,
        algorithm: read.algorithm,
        model,
        firmwareVersion,
        createdAt: now,
        expiresAt,
      },
    });
    return true;
  });
  if (!made) return deviceRefused;
  return { ok: true, deviceCode, secret, code, link: linkFor(secret), expiresAt, interval: POLL_SECONDS };
}

const byDeviceCode = (deviceCode: unknown) =>
  typeof deviceCode === 'string' && deviceCode.length > 0 && deviceCode.length <= 100
    ? prisma.brickDevicePairing.findUnique({ where: { deviceCodeDigest: digestOf(deviceCode) } })
    : Promise.resolve(null);

/** What the owner approved, in one value the device signs back: a press answers what the screen showed, nothing newer. */
const approvalOf = (pairing: Pick<BrickDevicePairing, 'claimedById' | 'botIds' | 'deviceName'>): string =>
  digestOf(JSON.stringify([pairing.claimedById, pairing.botIds, pairing.deviceName]));

/** The device's letters are printable ASCII, and the gateway cuts a name to 40 of them. */
const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/**
 * Who the device asks about ("Link to …?"). A name its letters can't draw, or none, becomes a short code for this link.
 * The phone shows the same words, so the two can be compared whatever the name is written in.
 */
export function nameOnDevice(name: string | null | undefined, pairingId: string, userId: string): string {
  const trimmed = name?.trim() ?? '';
  if (/^[\x20-\x7e]+$/.test(trimmed)) return trimmed.slice(0, 40).trim();
  const digest = digestOf(`${pairingId}:${userId}`);
  return `account ${[0, 1, 2, 3].map((i) => CODE_LETTERS[parseInt(digest.slice(i * 2, i * 2 + 2), 16) % CODE_LETTERS.length]).join('')}`;
}

/**
 * An approval stands only while every picked Brick is still its owner's: what both screens showed is what gets linked,
 * or nothing. When one has gone the link ends, so the device and the phone both say so. True when this ended it.
 */
async function endIfPickGone(pairing: BrickDevicePairing): Promise<boolean> {
  if (pairing.state !== 'approved' || !pairing.claimedById) return false;
  const still = await prisma.bot.count({ where: { id: { in: pairing.botIds }, ownerId: pairing.claimedById, roomId: null, deletedAt: null } });
  if (still === pairing.botIds.length) return false;
  // Only the pick that was looked at: one made since is left for the next ask
  const { count } = await prisma.brickDevicePairing.updateMany({ where: { id: pairing.id, state: 'approved', botIds: { equals: pairing.botIds } }, data: { state: 'ended' } });
  return count === 1;
}

export type DeviceState =
  | { state: 'show_code' }
  | { state: 'confirm'; owner: string; bricks: { name: string; look: string | null }[]; approval: string }
  | { state: 'linked' }
  | { state: 'ended' };

/** The device asks what to show. */
export async function pairingState(deviceCode: unknown, now: Date = new Date()): Promise<DeviceState> {
  const pairing = await byDeviceCode(deviceCode);
  if (!pairing || pairing.expiresAt <= now) return { state: 'ended' };
  if (pairing.state === 'open' || pairing.state === 'claimed') return { state: 'show_code' };
  if (pairing.state === 'linked') return { state: 'linked' };
  if (pairing.state !== 'approved' || !pairing.claimedById) return { state: 'ended' };
  if (await endIfPickGone(pairing)) return { state: 'ended' };
  const [owner, bots] = await Promise.all([
    prisma.user.findUnique({ where: { id: pairing.claimedById }, select: { name: true } }),
    prisma.bot.findMany({ where: { id: { in: pairing.botIds }, ownerId: pairing.claimedById, roomId: null, deletedAt: null }, select: { id: true, name: true, characterTextureId: true } }),
  ]);
  if (!owner) return { state: 'ended' };
  // Picked again while this was read: the next ask shows the new pick
  if (bots.length !== pairing.botIds.length) return { state: 'show_code' };
  const bricks = pairing.botIds.flatMap((id) => bots.filter((bot) => bot.id === id)).map((bot) => ({ name: bot.name, look: bot.characterTextureId }));
  return { state: 'confirm', owner: nameOnDevice(owner.name, pairing.id, pairing.claimedById), bricks, approval: approvalOf(pairing) };
}

export type Confirmed =
  | { ok: true; linked: false }
  | { ok: true; linked: true; token: string; expiresAt: Date; linkNumber: number; name: string; seats: SeatView[] }
  | Refusal;

/** The press on the device: Link or No. Signed, and Link makes the device, its seats, its first key and the log line in one go. */
export async function confirmPairing(
  input: { deviceCode: unknown; answer: unknown; approval: unknown; nextDigest?: unknown; signature: unknown },
  now: Date = new Date(),
): Promise<Confirmed> {
  const pairing = await byDeviceCode(input.deviceCode);
  if (!pairing || pairing.expiresAt <= now) return deviceRefused;
  const read = readPublicKey(pairing.publicKey);
  const answer = input.answer === 'link' || input.answer === 'refuse' ? input.answer : null;
  const approval = typeof input.approval === 'string' ? input.approval : '';
  if (!answer) return badRequest;
  // Link carries the digest of the device's first secret; No carries none
  const nextDigest = answer === 'link' && isDigest(input.nextDigest) ? input.nextDigest : '';
  if (answer === 'link' ? !nextDigest : (input.nextDigest ?? '') !== '') return badRequest;
  if (read?.algorithm === SEALED_ALGORITHM && !serverName()) return notSetUp;
  if (!read || !signedBy(read, 'confirm', [input.deviceCode as string, answer, approval, nextDigest], input.signature)) return deviceRefused;

  if (answer === 'refuse') {
    const { count } = await prisma.brickDevicePairing.updateMany({ where: { id: pairing.id, state: { in: ['open', 'claimed', 'approved'] } }, data: { state: 'refused' } });
    return count === 1 ? { ok: true, linked: false } : deviceRefused;
  }

  const ownerId = pairing.claimedById;
  if (!ownerId) return deviceRefused;
  const done = await prisma.$transaction(async (tx) => {
    // The Bricks first, then the key and the pairing: the order a Brick delete takes them in
    const owned = await holdOwnBricks(tx, ownerId, pairing.botIds);
    await lockKey(tx, pairing.publicKey);
    // The row is held, so of two presses that arrive together one links and the other finds it spent
    const [held] = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "brick_device_pairings" WHERE "id" = ${pairing.id} FOR UPDATE`;
    const row = held ? await tx.brickDevicePairing.findUnique({ where: { id: held.id } }) : null;
    if (!row || row.state !== 'approved' || row.expiresAt <= now || row.claimedById !== ownerId || approval !== approvalOf(row)) return null;
    const owner = await tx.user.findUnique({ where: { id: ownerId }, select: { id: true, email: true, isGuest: true } });
    if (!owner || owner.isGuest || !mayLinkDevice(owner, row)) return null;
    // Every picked Brick must still be theirs: what the screen showed is what gets linked, or nothing
    if (row.botIds.length === 0 || !row.botIds.every((id) => owned.has(id))) {
      await tx.brickDevicePairing.update({ where: { id: row.id }, data: { state: 'ended' } });
      return null;
    }

    const found = await tx.brickDevice.findUnique({ where: { publicKey: row.publicKey }, select: { id: true } });
    // Held before it is read, so a disconnect that came first is seen
    if (found) await lockDevice(tx, found.id);
    const before = found ? await tx.brickDevice.findUnique({ where: { id: found.id }, select: { id: true, ownerId: true, name: true, linkNumber: true, revokedAt: true } }) : null;
    let number = before?.linkNumber ?? 0;
    // Read before anything of the old record goes: what its owner is told names it
    let replaced: { ownerId: string; deviceId: string; name: string; linkNumber: number } | null = null;
    if (before && before.revokedAt === null) {
      // Only a sealed device links over its own live link: the press on it ends the old one here
      if (read.algorithm !== SEALED_ALGORITHM) return null;
      number = await endDevice(tx, before.id, ownerId, 'replaced', now);
      replaced = { ownerId: before.ownerId, deviceId: before.id, name: before.name, linkNumber: before.linkNumber };
    }
    const fields = { ownerId, name: row.deviceName ?? '', model: row.model, firmwareVersion: row.firmwareVersion, algorithm: row.algorithm, speechVersion: row.speechVersion, lastSeenAt: now, revokedAt: null, secretDigest: nextDigest, previousSecretDigest: null };
    let deviceId: string;
    if (before && before.ownerId === ownerId) {
      await tx.brickDevice.update({ where: { id: before.id }, data: { ...fields, linkNumber: { increment: 1 } } });
      deviceId = before.id;
    } else {
      // Another person's old record of this key goes, with its log; the link number carries on upward
      if (before) await tx.brickDevice.delete({ where: { id: before.id } });
      const made = await tx.brickDevice.create({ data: { ...fields, publicKey: row.publicKey, createdAt: now, linkNumber: number + 1 } });
      deviceId = made.id;
    }
    await tx.brickDeviceSeat.createMany({ data: row.botIds.map((botId, place) => ({ id: randomSecret(), deviceId, botId, place, addedAt: now })) });
    await tx.brickDeviceEvent.create({ data: { deviceId, kind: 'linked', byUserId: ownerId, at: now } });
    const minted = await mintToken(tx, deviceId, now);
    await tx.brickDevicePairing.update({ where: { id: row.id }, data: { state: 'linked', deviceId } });
    return { replaced, ownerId, deviceId, name: fields.name, ...minted, seats: await seatsOf(tx, deviceId, ownerId) };
  });
  if (!done) return deviceRefused;
  const { replaced } = done;
  // Another account's press: the first owner is told. The same owner linking again is only the notice of the new link
  if (replaced && replaced.ownerId !== done.ownerId) await tellMoved(replaced.ownerId, replaced.deviceId, replaced.name, replaced.linkNumber);
  else if (replaced) await clearLinkedNotice(replaced.ownerId, replaced.deviceId);
  await tellLinked(done.ownerId, done.deviceId, done.name, done.linkNumber);
  return { ok: true, linked: true, token: done.token, expiresAt: done.expiresAt, linkNumber: done.linkNumber, name: done.name, seats: done.seats };
}

const bySecret = (secret: unknown) =>
  typeof secret === 'string' && secret.length >= 20 && secret.length <= 100
    ? prisma.brickDevicePairing.findUnique({ where: { secretDigest: digestOf(secret) } })
    : Promise.resolve(null);

/**
 * What someone who may not link the device behind this link is told. A link that isn't found says nothing to an account a
 * listed key could let in: it may have run out.
 */
const notFor = (who: Linker, pairing: BrickDevicePairing | null): Refusal | null =>
  mayLinkDevice(who, pairing) ? null : !pairing && someSealedKeyListed() ? badCode : notAllowed;

/** The limits and the fence every step of the owner's side passes first. Every try is counted, allowed or not. */
async function mayTry(who: Linker, secret: unknown, now: Date): Promise<{ refused: Refusal; pairing?: undefined } | { refused?: undefined; pairing: BrickDevicePairing | null }> {
  if (!(await withinLimits([['account', who.id], ['ownerAddress', who.address]], now))) return { refused: tooMany };
  const pairing = await bySecret(secret);
  const refused = notFor(who, pairing);
  return refused ? { refused } : { pairing };
}

export type OwnerState = 'open' | 'claimed' | 'approved' | 'linked' | 'refused' | 'ended';
export type Opened = { ok: true; state: OwnerState; model: string; startedAt: Date; expiresAt: Date; deviceName: string | null; botIds: string[]; deviceId: string | null; shownAs?: string } | Refusal;

const view = (pairing: BrickDevicePairing): Opened => ({
  ok: true,
  state: pairing.state as OwnerState,
  model: pairing.model,
  startedAt: pairing.createdAt,
  expiresAt: pairing.expiresAt,
  deviceName: pairing.deviceName,
  botIds: pairing.botIds,
  deviceId: pairing.deviceId,
});

/** The view, with what the device is asking once it waits for the press. */
async function shownView(db: Pick<Prisma.TransactionClient, 'user'>, pairing: BrickDevicePairing): Promise<Opened> {
  const plainView = view(pairing);
  if (!plainView.ok || pairing.state !== 'approved' || !pairing.claimedById) return plainView;
  const owner = await db.user.findUnique({ where: { id: pairing.claimedById }, select: { name: true } });
  return { ...plainView, shownAs: nameOnDevice(owner?.name, pairing.id, pairing.claimedById) };
}

/** A live pairing this person may look at: one nobody has claimed, or their own. */
const theirs = (pairing: BrickDevicePairing | null, userId: string, now: Date): pairing is BrickDevicePairing =>
  !!pairing && pairing.expiresAt > now && pairing.state !== 'ended' && (pairing.state === 'open' ? true : pairing.claimedById === userId);

/** The owner opens the link: the model and when it started, never a name the device gave itself. */
export async function openPairing(who: Linker, secret: unknown, now: Date = new Date()): Promise<Opened> {
  const { refused, pairing } = await mayTry(who, secret, now);
  if (refused) return refused;
  return theirs(pairing, who.id, now) ? shownView(prisma, pairing) : badCode;
}

/**
 * Where the owner's own link has got to, asked while the phone waits for the press. Not counted as a try. A link that
 * ended or ran out says so for as long as its record is kept, so the phone claims "nothing was linked" only when told.
 */
export async function pairingStatus(who: Linker, secret: unknown, now: Date = new Date()): Promise<Opened> {
  let pairing = await bySecret(secret);
  const refused = notFor(who, pairing);
  if (refused) return refused;
  if (!pairing || pairing.claimedById !== who.id) return badCode;
  if (pairing.expiresAt <= now) {
    // Closed before it is read again: a press still under way is either waited for and seen, or finds it closed
    await prisma.brickDevicePairing.updateMany({ where: { id: pairing.id, state: { in: ['claimed', 'approved'] } }, data: { state: 'ended' } });
    pairing = await prisma.brickDevicePairing.findUnique({ where: { id: pairing.id } });
  } else if (await endIfPickGone(pairing)) {
    pairing = await prisma.brickDevicePairing.findUnique({ where: { id: pairing.id } });
  }
  return pairing ? shownView(prisma, pairing) : badCode;
}

/** The owner types the six digits from the device's screen. Five wrong tries end the link being made. */
export async function sendDigits(who: Linker, secret: unknown, code: unknown, now: Date = new Date()): Promise<Opened> {
  const { refused, pairing: found } = await mayTry(who, secret, now);
  if (refused) return refused;
  if (typeof secret !== 'string' || typeof code !== 'string' || !/^\d{6}$/.test(code)) return badCode;
  if (!found) return badCode;
  return prisma.$transaction(async (tx) => {
    // Held, so two people typing at once are answered one after the other and every wrong try is counted
    await tx.$queryRaw`SELECT "id" FROM "brick_device_pairings" WHERE "id" = ${found.id} FOR UPDATE`;
    const pairing = await tx.brickDevicePairing.findUnique({ where: { id: found.id } });
    if (!theirs(pairing, who.id, now)) return badCode;
    if (!sameText(pairing.codeDigest, digestOf(`${secret}:${code}`))) {
      // A finished link stays as it finished, whatever is typed late
      if (pairing.state === 'linked' || pairing.state === 'refused') return badCode;
      const wrongTries = pairing.wrongTries + 1;
      await tx.brickDevicePairing.update({ where: { id: pairing.id }, data: { wrongTries, ...(wrongTries >= MAX_WRONG_TRIES ? { state: 'ended' } : {}) } });
      return badCode;
    }
    if (pairing.state !== 'open') return shownView(tx, pairing);
    return view(await tx.brickDevicePairing.update({ where: { id: pairing.id }, data: { state: 'claimed', claimedById: who.id } }));
  });
}

/**
 * The owner picks the Bricks, in order, and names the device. Orbit checks here, and again at the press, that each one
 * is theirs. Whether their sign-in is recent enough is the route's to check.
 */
export async function approvePairing(who: Linker, secret: unknown, botIds: string[], name: string, speechVersion = 0, now: Date = new Date()): Promise<Opened> {
  const { refused, pairing: found } = await mayTry(who, secret, now);
  if (refused) return refused;
  if (!found || found.claimedById !== who.id) return badCode;
  const picked = [...new Set(botIds)];
  return prisma.$transaction(async (tx) => {
    const owned = await holdOwnBricks(tx, who.id, picked);
    if (picked.length === 0 || !picked.every((id) => owned.has(id))) return { ok: false as const, status: 400, error: 'Pick from your own Bricks.' };
    const { count } = await tx.brickDevicePairing.updateMany({
      where: { id: found.id, claimedById: who.id, state: { in: ['claimed', 'approved'] }, expiresAt: { gt: now } },
      data: { state: 'approved', botIds: picked, deviceName: name },
    });
    if (count !== 1) return badCode;
    // After the pick, never with it: writing the pick clears an earlier yes in the database (migration 254)
    await tx.brickDevicePairing.update({ where: { id: found.id }, data: { speechVersion } });
    return shownView(tx, await tx.brickDevicePairing.findUniqueOrThrow({ where: { id: found.id } }));
  });
}

/**
 * The owner changes their mind on the phone. The answer says where the link ended up, which the phone shows: `ended` or
 * `refused` means nothing was linked, `linked` means the press on the device came first and the device is theirs to
 * disconnect. A link that is gone or not theirs is `badCode`, which says nothing either way.
 */
export async function cancelPairing(who: Linker, secret: unknown): Promise<Opened> {
  const pairing = await bySecret(secret);
  if (!pairing) return badCode;
  await prisma.brickDevicePairing.updateMany({ where: { id: pairing.id, claimedById: who.id, state: { in: ['claimed', 'approved'] } }, data: { state: 'ended' } });
  // Read after the write: a press that held the row is waited for, and seen
  const after = await prisma.brickDevicePairing.findUnique({ where: { id: pairing.id } });
  return after && after.claimedById === who.id ? view(after) : badCode;
}
