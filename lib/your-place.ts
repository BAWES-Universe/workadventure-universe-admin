/**
 * "Your place": a private room somebody is given when they sign up, with a door to Headquarters (Khalid's yes,
 * 23 Dec 2026). It is in a universe of their own, members only. Nobody is taken there: a link opens what it names.
 */
import * as Sentry from '@sentry/nextjs';
import { prisma } from './db';
import { calledBy, ownWorld } from './first-place';
import { reserveRoomAddress } from './room-wam';

export const PLACE_ROOM_SLUG = 'my-place';
/** The map a place starts on. */
const PLACE_TEMPLATE = { template: 'knowledge-room', map: 'quiet-observatory' };
/** The tag the game reads to know a player is standing in their own place. */
export const PLACE_OWNER_TAG = 'place-owner';

/** Gives a new account its place. Signing up never fails over it. */
export async function makeYourPlace(user: { id: string; name?: string | null }): Promise<void> {
  try {
    const map = await prisma.roomTemplateMap.findFirst({
      where: { slug: PLACE_TEMPLATE.map, isActive: true, template: { slug: PLACE_TEMPLATE.template } },
      select: { id: true, mapUrl: true },
    });
    if (!map) return;
    const has = await prisma.room.findFirst({
      where: { isPlace: true, world: { universe: { ownerId: user.id } } },
      select: { id: true },
    });
    if (has) return;
    const world = await ownWorld(user, prisma, { ownedOnly: true });
    const called = calledBy(user.name);
    await reserveRoomAddress(prisma, world.universe.slug, world.slug, PLACE_ROOM_SLUG, (tx) =>
      tx.room.create({
        data: {
          worldId: world.id,
          slug: PLACE_ROOM_SLUG,
          name: called ? `${called}'s place` : 'My place',
          mapUrl: map.mapUrl,
          templateMapId: map.id,
          isPublic: false,
          isPlace: true,
        },
      }),
    );
  } catch (error) {
    console.warn('Could not make a place for a new account:', error);
    Sentry.captureException(error);
  }
}
