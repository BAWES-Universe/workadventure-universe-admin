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

/** "earlier-<hash>" of a history id, without the row number a second one carries. */
const historyOf = (id: string): string => id.split('-').slice(0, 2).join('-');

/**
 * The ids of what is kept as history of them (#505): made from their sign-ins, or from an address they had before (a row that
 * names them says which), numbered ones too, whether a row or only a mark of a thing forgotten is left under it. `others` are
 * those another account has a row under, or whose address is another account's now: they are left alone.
 */
async function historyIds(userId: string, own: string[]): Promise<{ ids: string[]; others: string[] }> {
  const named = await prisma.botsMemory.findMany({ where: { userId, userUuid: { startsWith: 'earlier-' } }, select: { userUuid: true }, distinct: ['userUuid'] });
  const bases = [...new Set([...own, ...named.map((row) => historyOf(row.userUuid))])];
  const numbered = { OR: bases.map((base) => ({ userUuid: { startsWith: `${base}-` } })) };
  const found = await Promise.all([
    prisma.botsMemory.findMany({ where: numbered, select: { userUuid: true }, distinct: ['userUuid'] }),
    prisma.botMemoryItemForget.findMany({ where: numbered, select: { userUuid: true }, distinct: ['userUuid'] }),
  ]);
  const ids = [...new Set([...bases, ...named.map((row) => row.userUuid), ...found.flat().map((row) => row.userUuid)])];
  const theirs = await prisma.botsMemory.findMany({
    where: { userUuid: { in: [...ids, ...bases.map((base) => base.replace('earlier-', 'unverified-'))] }, AND: [{ userId: { not: null } }, { userId: { not: userId } }] },
    select: { userUuid: true },
    distinct: ['userUuid'],
  });
  // A live row of another account under the saved id: the address is theirs now, and so is what was forgotten under its history
  const held = new Set(theirs.map((row) => row.userUuid.replace('unverified-', 'earlier-')));
  return { ids, others: ids.filter((id) => held.has(id) || held.has(historyOf(id))) };
}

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
  const history = await historyIds(userId, made.flatMap((id) => earlierIdOf(id) ?? []));
  const all = [...new Set([user.id, ...made, ...history.ids, ...setAside])].filter(Boolean);
  // "Each account to its own rows": an id another account answers to is left to that account
  const others = await prisma.user.findMany({
    where: { id: { not: userId }, OR: [{ uuid: { in: all } }, { email: { in: all } }, { id: { in: all } }] },
    select: { id: true, uuid: true, email: true },
  });
  const taken = new Set([...history.others, ...others.flatMap((other) => [other.id, other.uuid, ...(other.email ? [other.email, storedPlayerId(other.email)] : [])])]);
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
