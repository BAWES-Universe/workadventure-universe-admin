import type { Prisma } from '@prisma/client';
import { prisma } from './db';

// An address a room has left keeps leading to it, until another room takes that address. A room that is at an
// address always wins: these are only read when none is there.

export type Address = { universe: string; world: string; slug: string };

const at = ({ universe, world, slug }: Address) => ({ universeSlug: universe, worldSlug: world, roomSlug: slug });

/** Run in the transaction that renames: each room's old address leads to it from now on. */
export async function leaveForwards(
  tx: Prisma.TransactionClient, rooms: (Address & { id: string })[], next: (room: Address) => Address
) {
  if (!rooms.length) return;
  // Whatever led from the new addresses ends here: these rooms are at them now.
  await tx.roomForward.deleteMany({ where: { OR: rooms.flatMap(room => [at(room), at(next(room))]) } });
  await tx.roomForward.createMany({ data: rooms.map(room => ({ ...at(room), roomId: room.id })) });
}

/** A new or renamed room is at this address now, so nothing leads from it to another one. */
export async function claimAddress(db: Prisma.TransactionClient, universe: string, world: string, slug: string) {
  await db.roomForward.deleteMany({ where: at({ universe, world, slug }) });
}

/** The room that left this address, where it is now. */
export async function forwardedRoom(universe: string, world: string, slug: string) {
  const forward = await prisma.roomForward.findUnique({
    where: { universeSlug_worldSlug_roomSlug: at({ universe, world, slug }) },
    select: {
      room: {
        select: {
          id: true, slug: true, isPublic: true,
          world: { select: { id: true, slug: true, isPublic: true, universe: { select: { slug: true, isPublic: true } } } },
        },
      },
    },
  });
  return forward?.room ?? null;
}
