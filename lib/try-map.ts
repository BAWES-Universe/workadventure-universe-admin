/**
 * "Walk through it first": a room that is only an address. It opens one listed map for one person, in the world they are
 * making a room in, and nothing about it is saved: no room, no room file, no visit.
 *
 * The address is /@/universe/world/_try-<map>-<person>, or _check-… for a super admin looking from the list of maps
 * (which may be hidden). The person part is made from their account, so the address lets nobody else in.
 */
import { createHash } from 'node:crypto';
import { prisma } from './db';

export type TryFrom = 'try' | 'check';

const TRY_SLUG = /^_(try|check)-([A-Za-z0-9-]{1,64})-([0-9a-f]{16})$/;

export const tryTag = (userId: string) => createHash('sha256').update(`walk-through:${userId}`).digest('hex').slice(0, 16);

export const tryRoomSlug = (from: TryFrom, mapId: string, userId: string) => `_${from}-${mapId}-${tryTag(userId)}`;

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
