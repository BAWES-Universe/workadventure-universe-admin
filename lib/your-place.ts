/**
 * "Your place": a private room somebody is given when they sign up, with a door to Headquarters (Khalid's yes,
 * 23 Dec 2026). It is in a universe of their own, members only. Nobody is taken there: a link opens what it names.
 */
import * as Sentry from '@sentry/nextjs';
import { prisma } from './db';
import { calledBy, ownWorld } from './first-place';
import { reserveRoomAddress, RoomAddressError } from './room-wam';

export const PLACE_ROOM_SLUG = 'my-place';
/** Where it goes when somebody's own room, or a saved map, already has that address. */
const PLACE_ROOM_SLUGS = [PLACE_ROOM_SLUG, `${PLACE_ROOM_SLUG}-2`, `${PLACE_ROOM_SLUG}-3`];
const addressTaken = (error: unknown) =>
  error instanceof RoomAddressError ? error.status === 409 : (error as { code?: string } | null)?.code === 'P2002';
/** Accounts already reported: one still due is tried again on every visit, and is reported once per server run. */
const reported = new Set<string>();
/** The map a place starts on. */
const PLACE_TEMPLATE = { template: 'knowledge-room', map: 'quiet-observatory' };
/** The tag the game reads to know a player is standing in their own place. */
export const PLACE_OWNER_TAG = 'place-owner';
/** Added only while the place is closed to everybody else, so the card never calls an opened place "members only". */
export const PLACE_MEMBERS_ONLY_TAG = 'place-members-only';

/** What the game is told about the person's own place. */
export const placeTags = (openToEveryone: boolean): string[] =>
  openToEveryone ? [PLACE_OWNER_TAG] : [PLACE_OWNER_TAG, PLACE_MEMBERS_ONLY_TAG];

/**
 * Gives a new account its place. Signing up never fails over it: the account stays due one, and the next visit tries
 * again. Once made it is never due again, so a place somebody deletes does not come back.
 */
export async function makeYourPlace(user: { id: string; name?: string | null }): Promise<void> {
  const mine = () =>
    prisma.room.findFirst({ where: { isPlace: true, world: { universe: { ownerId: user.id } } }, select: { id: true } });
  const report = (error: unknown) => {
    console.warn('Could not make a place for a new account:', error);
    if (!reported.has(user.id)) Sentry.captureException(error);
    reported.add(user.id);
  };
  try {
    const map = await prisma.roomTemplateMap.findFirst({
      where: { slug: PLACE_TEMPLATE.map, isActive: true, template: { slug: PLACE_TEMPLATE.template } },
      select: { id: true, mapUrl: true },
    });
    if (!map) return;
    if (await mine()) return await settled(user.id);
    const world = await ownWorld(user, prisma, { ownedOnly: true });
    const called = calledBy(user.name);
    const make = (slug: string) =>
      reserveRoomAddress(prisma, world.universe.slug, world.slug, slug, async (tx) => {
        const room = await tx.room.create({
          data: {
            worldId: world.id,
            slug,
            name: called ? `${called}'s place` : 'My place',
            mapUrl: map.mapUrl,
            templateMapId: map.id,
            isPublic: false,
            isPlace: true,
          },
        });
        // With the room or not at all: a place made and still "due" would come back after being deleted.
        await tx.user.update({ where: { id: user.id }, data: { placeDue: false } });
        return room;
      });
    for (const slug of PLACE_ROOM_SLUGS) {
      try {
        await make(slug);
        break;
      } catch (error) {
        // Another request may have made the place meanwhile: never a second one.
        if (!addressTaken(error) || slug === PLACE_ROOM_SLUGS.at(-1) || (await mine())) throw error;
      }
    }
  } catch (error) {
    // Asked for twice at once, the other request made it first: nothing went wrong.
    if (await mine().then(Boolean, () => false)) await settled(user.id).catch(report);
    else report(error);
  }
}

async function settled(userId: string): Promise<void> {
  await prisma.user.update({ where: { id: userId }, data: { placeDue: false } });
}
