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

/**
 * One lock for every change to a device, so that two of the owner's own taps never interleave. Whoever also holds the
 * device's row takes this first. Taking it twice in one transaction is harmless.
 */
export async function lockDevice(tx: Db, deviceId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`brick-device:${deviceId}`}))`;
}

/**
 * Ends a device's link, at once and also while it sleeps: no token it holds is good after this, and its key can only
 * start a new link. The caller holds `lockDevice`. The seats go first, then the device's row: the order a Brick delete
 * takes them in.
 */
export async function endDevice(tx: Db, deviceId: string, byUserId: string, kind: 'disconnected' | 'copied', now: Date): Promise<number> {
  await tx.brickDeviceSeat.deleteMany({ where: { deviceId } });
  const { linkNumber } = await tx.brickDevice.update({ where: { id: deviceId }, data: { revokedAt: now, linkNumber: { increment: 1 } }, select: { linkNumber: true } });
  await tx.brickDeviceToken.updateMany({ where: { deviceId, revokedAt: null }, data: { revokedAt: now } });
  await tx.brickDeviceEvent.create({ data: { deviceId, kind, byUserId, at: now } });
  return linkNumber;
}

/**
 * Every device of one person, ended at once: the account is leaving. A link waiting for its press is ended too. Nothing
 * here comes back with "Keep my account": a device is linked again instead.
 */
export async function endAllDevices(tx: Db, ownerId: string, now: Date): Promise<void> {
  await tx.brickDevicePairing.updateMany({ where: { claimedById: ownerId, state: { in: ['claimed', 'approved'] } }, data: { state: 'ended' } });
  const devices = await tx.brickDevice.findMany({ where: { ownerId, revokedAt: null }, select: { id: true }, orderBy: { id: 'asc' } });
  for (const { id } of devices) {
    await lockDevice(tx, id);
    // Disconnected by its owner while this waited for the lock: nothing left to end
    if (await tx.brickDevice.findFirst({ where: { id, ownerId, revokedAt: null }, select: { id: true } })) await endDevice(tx, id, ownerId, 'disconnected', now);
  }
}
