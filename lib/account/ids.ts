import { createHash, createHmac } from 'node:crypto';
import { prisma } from '@/lib/db';
import { earlierIdOf, storedPlayerId, unverifiedGuestId } from '@/lib/player-id';
import { derivedKey } from '@/lib/encryption';

/**
 * Every way one account is written down (Orbit #508, #509). A row can name a person by their Orbit id, their sign-in id, their
 * email, the saved player id made from either (#505), their chat id, or a guest id their device used before they signed in.
 */
export interface Person {
  userId: string;
  uuid: string;
  email: string | null;
  matrixChatId: string | null;
  /** Every id their rows may be kept under. Never one that names another account. */
  refs: string[];
  /** The meter's spelling: `person:<id>` and `guest:<ref>`. */
  keys: string[];
  /** Takes the place of their id in rows that stay for totals. Cannot be turned back into the person. */
  token: string;
}

/** The one-way code an erased account is remembered by. The account id is random, so the code says nothing about anyone. */
export const accountCode = (userId: string): string => createHash('sha256').update(`universe-account:${userId}`).digest('hex');

/** A one-way code of a sign-in (its id or email), for the bans that outlive an account. Keyed, so an email cannot be guessed from it. */
export const signInCode = (signIn: string): string => createHmac('sha256', derivedKey('universe-account-sign-in')).update(signIn.trim().toLowerCase()).digest('hex');

/** What is shown for a person whose account was erased, on a row that stays. */
export const GONE = 'Someone who left';

export const erasedToken = (userId: string): string => `erased-${accountCode(userId).slice(0, 32)}`;

export async function personOf(userId: string): Promise<Person | null> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, uuid: true, email: true, matrixChatId: true } });
  if (!user) return null;
  const [handovers, pending, visits] = await Promise.all([
    prisma.guestBrickHandover.findMany({ where: { userId }, select: { guestKey: true } }),
    prisma.guestBrickPendingHandover.findMany({ where: { userId }, select: { guestKey: true } }),
    prisma.roomAccess.findMany({ where: { userId, userUuid: { not: null } }, select: { userUuid: true }, distinct: ['userUuid'] }),
  ]);
  const signIns = [user.uuid, ...(user.email ? [user.email, user.email.toLowerCase()] : [])];
  const made = [
    ...signIns,
    ...signIns.map(storedPlayerId),
    // A sign-in that could not be checked is kept under the guest id made from what it sent
    ...signIns.map(unverifiedGuestId),
    ...(user.matrixChatId ? [user.matrixChatId] : []),
    ...handovers.map((row) => row.guestKey),
    ...pending.map((row) => row.guestKey),
    ...visits.map((row) => row.userUuid as string),
  ];
  // Their rows that were set aside when another account took over the address (#505): "apart-<hash>-<their id>", with a row number for a second one
  const apart = { userUuid: { startsWith: 'apart-', contains: userId } };
  const held = await Promise.all([
    prisma.botsMemory.findMany({ where: apart, select: { userUuid: true }, distinct: ['userUuid'] }),
    prisma.botMemoryItemForget.findMany({ where: apart, select: { userUuid: true }, distinct: ['userUuid'] }),
    prisma.botMemoryForget.findMany({ where: apart, select: { userUuid: true }, distinct: ['userUuid'] }),
  ]);
  const setAside = held.flat().flatMap((row) => (row.userUuid && new RegExp(`-${userId}(-[0-9]+)?$`).test(row.userUuid) ? [row.userUuid] : []));
  const all = [...new Set([user.id, ...made, ...made.flatMap((id) => earlierIdOf(id) ?? []), ...setAside])].filter(Boolean);
  // "Each account to its own rows": an id another account answers to is left to that account
  const others = await prisma.user.findMany({
    where: { id: { not: userId }, OR: [{ uuid: { in: all } }, { email: { in: all } }, { id: { in: all } }] },
    select: { id: true, uuid: true, email: true },
  });
  const taken = new Set(others.flatMap((other) => [other.id, other.uuid, ...(other.email ? [other.email, storedPlayerId(other.email)] : [])]));
  const refs = all.filter((ref) => !taken.has(ref));
  return {
    userId: user.id,
    uuid: user.uuid,
    email: user.email,
    matrixChatId: user.matrixChatId,
    refs,
    keys: [`person:${user.id}`, ...refs.map((ref) => `guest:${ref}`)],
    token: erasedToken(user.id),
  };
}
