/**
 * "Walk through it first": a room that is only an address. It opens one listed map for one person, in the world they are
 * making a room in, and nothing about it is saved: no room, no room file, no visit.
 *
 * The address is /@/universe/world/_try-<map>-<person>, or _check-… for a super admin looking from the list of maps
 * (which may be hidden). The person part is made from their account, so the address lets nobody else in.
 */
import { createHash, createHmac } from 'node:crypto';
import { prisma } from './db';
import { isSuperAdmin } from './super-admin';

export type TryFrom = 'try' | 'check';

const TRY_SLUG = /^_(try|check)-([A-Za-z0-9-]{1,64})-([0-9a-f]{16})$/;

/**
 * The person part of an address. A 'check' one opens a hidden map, so it is signed with a key only Orbit holds: the game
 * server, which shows no sign-in, can then tell that Orbit issued it to a super admin and nobody made it up. Without
 * the key there is no such part: no 'check' address is signed or accepted.
 */
export function tryTag(from: TryFrom, mapId: string, userId: string): string | null {
  const key = process.env.ENCRYPTION_KEY;
  if (from === 'check' && !key) return null;
  const made =
    from === 'check'
      ? createHmac('sha256', key as string).update(`walk-through:check:${mapId}:${userId}`)
      : createHash('sha256').update(`walk-through:${userId}`);
  return made.digest('hex').slice(0, 16);
}

export function tryRoomSlug(from: TryFrom, mapId: string, userId: string) {
  const tag = tryTag(from, mapId, userId);
  if (!tag) throw new Error('ENCRYPTION_KEY environment variable is not set');
  return `_${from}-${mapId}-${tag}`;
}

/** Whether Orbit issued this 'check' address to somebody who is a super admin now. */
export async function isSuperAdminsAddress({ mapId, who }: { mapId: string; who: string }) {
  const emails = (process.env.SUPER_ADMINS ?? '').split(',').map((email) => email.trim()).filter(Boolean);
  if (!emails.length) return false;
  const users = await prisma.user.findMany({
    where: { OR: emails.map((email) => ({ email: { equals: email, mode: 'insensitive' as const } })) },
    select: { id: true, email: true },
  });
  return users.some((user) => isSuperAdmin(user.email) && tryTag('check', mapId, user.id) === who);
}

export function parseTryRoom(slug: string): { from: TryFrom; mapId: string; who: string } | null {
  const match = TRY_SLUG.exec(slug);
  return match ? { from: match[1] as TryFrom, mapId: match[2], who: match[3] } : null;
}

/** The map an address like this may open: one that is listed, or any map for a super admin looking from the list. */
export function findTryMap(mapId: string, from: TryFrom, superAdmin: boolean) {
  if (from === 'check' && !superAdmin) return Promise.resolve(null);
  return prisma.roomTemplateMap.findFirst({
    where:
      from === 'check'
        ? { id: mapId }
        : { id: mapId, isActive: true, template: { isActive: true, visibility: 'public', category: { isActive: true } } },
    select: { id: true, name: true, mapUrl: true },
  });
}
