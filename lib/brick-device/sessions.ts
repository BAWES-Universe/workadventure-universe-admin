import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { isTestAccount, mayLinkDevice } from './allowed';
import { digestOf, readPublicKey, sameText, signedBy } from './crypto';
import { badCode, notAllowed, tooMany, type Refusal } from './errors';
import { withinLimits } from './limits';
import { OK_QUESTION } from './ok-question';
import type { Linker } from './pairing';
import { lockDevice } from './seats';
import { clearAskingNotice, tellReplaced } from './told';
import { OPEN_LIFE_MS } from './values';

/**
 * The owner's OK after a restart (contract part 7). What a board stores opens nothing by itself: at each start it makes
 * a key pair that lives in working memory, and signs in with both keys. Such a link is `waiting` until the owner types
 * the four digits on the device into their signed-in phone. It is then `open` for that session key alone, until the
 * device restarts (a new key), its link number goes up, it is disconnected, or a day has passed.
 */
type Tx = Prisma.TransactionClient;

/** Whether this link needs the OK. Anyone who is not a made-up test account does, whatever the record says. */
export const needsOk = (device: { needsOk: boolean }, owner: { id: string; email: string | null }): boolean => device.needsOk || !isTestAccount(owner);

/**
 * The digest of the session key a sign-in or a press carries, proven by its own signature over `about` (the challenge
 * or the device code). Null when none is carried, false when what is carried does not hold.
 */
export function readSessionKey(publicKey: string, about: string, sessionKey: unknown, sessionSignature: unknown): { text: string; digest: string } | null | false {
  if (sessionKey === undefined && sessionSignature === undefined) return null;
  const read = readPublicKey(sessionKey);
  // The stored key is no session key: a copy of the storage would hold it
  if (!read || read.text === publicKey || !signedBy(read.key, 'session', [about, publicKey, read.text], sessionSignature)) return false;
  return { text: read.text, digest: digestOf(read.text) };
}

/** Whether this session key has its owner's OK under the device's current link number. */
export async function isOpen(tx: Tx, device: { id: string; linkNumber: number }, keyDigest: string | null, now: Date): Promise<boolean> {
  if (!keyDigest) return false;
  return (await tx.brickDeviceSession.count({ where: { deviceId: device.id, keyDigest, linkNumber: device.linkNumber, state: 'open', expiresAt: { gt: now } } })) === 1;
}

/**
 * Lets one session key in for a day and ends every other session of the device: one holder at a time. The caller holds
 * the device's lock. Answers how many sessions that were still let in have ended.
 */
export async function openSession(tx: Tx, device: { id: string; linkNumber: number }, keyDigest: string, now: Date): Promise<number> {
  const { count } = await tx.brickDeviceSession.updateMany({
    where: { deviceId: device.id, keyDigest: { not: keyDigest }, linkNumber: device.linkNumber, state: 'open', expiresAt: { gt: now } },
    data: { state: 'ended' },
  });
  const fields = { linkNumber: device.linkNumber, state: 'open', codeDigest: null, wrongTries: 0, expiresAt: new Date(now.getTime() + OPEN_LIFE_MS) };
  await tx.brickDeviceSession.upsert({
    where: { deviceId_keyDigest: { deviceId: device.id, keyDigest } },
    create: { deviceId: device.id, keyDigest, createdAt: now, ...fields },
    update: fields,
  });
  return count;
}

/** What is kept of the four digits: bound to the device, so the same digits elsewhere are another digest. */
export const codeDigestOf = (deviceId: string, code: string): string => digestOf(`${deviceId}:${code}`);

/**
 * The owner types the four digits from their device's screen. Five wrong tries end what is asking. The digits are shown
 * only on the device, so a copy asking from elsewhere is not let in by a careless tap.
 */
export async function letIn(who: Linker, deviceId: string, code: unknown, now: Date = new Date()): Promise<{ ok: true } | Refusal> {
  if (!mayLinkDevice(who)) return notAllowed;
  if (!(await withinLimits([['account', who.id], ['ownerAddress', who.address]], now))) return tooMany;
  if (!OK_QUESTION.reads(code)) return badCode;
  const given = codeDigestOf(deviceId, code);
  const done = await prisma.$transaction(async (tx) => {
    await lockDevice(tx, deviceId);
    const device = await tx.brickDevice.findFirst({ where: { id: deviceId, ownerId: who.id, revokedAt: null }, select: { id: true, name: true, linkNumber: true } });
    if (!device) return null;
    const asking = { deviceId, state: 'asking', linkNumber: device.linkNumber, expiresAt: { gt: now } };
    const match = (await tx.brickDeviceSession.findMany({ where: asking })).find((row) => !!row.codeDigest && sameText(row.codeDigest, given));
    if (!match) {
      await tx.brickDeviceSession.updateMany({ where: asking, data: { wrongTries: { increment: 1 } } });
      await tx.brickDeviceSession.updateMany({ where: { ...asking, wrongTries: { gte: OK_QUESTION.wrongTries } }, data: { state: 'ended' } });
      return null;
    }
    return { name: device.name, replaced: await openSession(tx, device, match.keyDigest, now) };
  });
  if (!done) return badCode;
  await clearAskingNotice(who.id, deviceId);
  if (done.replaced > 0) await tellReplaced(who.id, deviceId, done.name, now);
  return { ok: true };
}
