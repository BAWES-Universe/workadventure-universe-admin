import type { Prisma } from '@prisma/client';

type Db = Prisma.TransactionClient;

/** A Brick as a device shows it: its name and look come from Orbit's own records, never from the device. */
export interface SeatView {
  seat: string;
  name: string;
  look: string | null;
}

/**
 * The owner's own, not deleted Bricks among these, held so that a delete or a change of owner waits for this
 * transaction. Taken BEFORE the device's own lock, the order a Brick delete takes them in (the Brick, then its seats).
 */
export async function holdOwnBricks(tx: Db, ownerId: string, botIds: string[]): Promise<Set<string>> {
  if (botIds.length === 0) return new Set();
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "bots" WHERE "id" = ANY(${botIds}) AND "owner_id" = ${ownerId} AND "room_id" IS NULL AND "deleted_at" IS NULL FOR SHARE`;
  return new Set(rows.map((row) => row.id));
}

/** The seats whose Brick the owner still owns, in order. */
export async function seatsOf(db: Pick<Db, 'brickDeviceSeat'>, deviceId: string, ownerId: string): Promise<SeatView[]> {
  const seats = await db.brickDeviceSeat.findMany({
    where: { deviceId, bot: { ownerId, roomId: null, deletedAt: null } },
    orderBy: [{ place: 'asc' }, { addedAt: 'asc' }],
    select: { id: true, bot: { select: { name: true, characterTextureId: true } } },
  });
  return seats.map((seat) => ({ seat: seat.id, name: seat.bot.name, look: seat.bot.characterTextureId }));
}

/** One lock for every change to a device, so that two of the owner's own taps never interleave. */
export async function lockDevice(tx: Db, deviceId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`brick-device:${deviceId}`}))`;
}
