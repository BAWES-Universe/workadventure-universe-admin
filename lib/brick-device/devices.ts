import { prisma } from '@/lib/db';
import { REPLY_HOLD_MS } from '@/lib/speech-reserved';
import { mayLinkDevice } from './allowed';
import { randomSecret } from './crypto';
import { noDevice, type Refusal } from './errors';
import { endDevice, holdOwnBricks, lockDevice } from './seats';
import { clearLinkedNotice } from './told';
import { keepLastSeenToTheDay } from './tokens';
import { LIMIT_WINDOW_MS, ON_NOW_MS, TURN_KEPT_MS } from './values';
import { settleSpeech } from './turns';

/** A person's own devices: the list, a new name, which Bricks live on one and in what order, and Disconnect. */

export interface DeviceView {
  id: string;
  name: string;
  model: string;
  createdAt: Date;
  lastSeenAt: Date | null;
  onNow: boolean;
  /** The Bricks on it, in order. */
  botIds: string[];
}

export interface DeviceList {
  devices: DeviceView[];
  /** The person's own Bricks, for the switches. */
  bricks: { id: string; name: string; description: string | null; look: string | null; enabled: boolean }[];
  /** Whether this account may link a device at all (see allowed.ts). */
  canLink: boolean;
  /** Disconnected devices that had apps and haven't said they erased them. */
  erasing: { id: string; name: string }[];
}

export async function listDevices(user: { id: string; email: string | null }, now: Date = new Date()): Promise<DeviceList> {
  await keepLastSeenToTheDay(now);
  const [devices, bricks, gone] = await Promise.all([
    prisma.brickDevice.findMany({
      where: { ownerId: user.id, revokedAt: null },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      include: { seats: { where: { bot: { ownerId: user.id, roomId: null, deletedAt: null } }, orderBy: [{ place: 'asc' }, { addedAt: 'asc' }], select: { botId: true } } },
    }),
    prisma.bot.findMany({
      where: { ownerId: user.id, roomId: null, deletedAt: null },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, name: true, description: true, characterTextureId: true, enabled: true },
    }),
    // A device whose list of apps ever changed has had one
    prisma.brickDevice.findMany({ where: { ownerId: user.id, revokedAt: { not: null }, appsRev: { gt: 0 } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { id: true, name: true, revokedAt: true, appsWipedAt: true } }),
  ]);
  return {
    devices: devices.map((device) => ({
      id: device.id,
      name: device.name,
      model: device.model,
      createdAt: device.createdAt,
      lastSeenAt: device.lastSeenAt,
      onNow: !!device.lastSeenAt && now.getTime() - device.lastSeenAt.getTime() < ON_NOW_MS,
      botIds: device.seats.map((seat) => seat.botId),
    })),
    bricks: bricks.map(({ characterTextureId, ...brick }) => ({ ...brick, look: characterTextureId })),
    canLink: mayLinkDevice(user),
    erasing: gone.filter((device) => !device.appsWipedAt || device.appsWipedAt < device.revokedAt!).map(({ id, name }) => ({ id, name })),
  };
}

/**
 * A new name, or the Bricks on it in order. A Brick that is left out loses its seat (the database raises the link number,
 * so the device signs in again); one that is added gets a new seat; one that stays keeps the seat it has. A device is
 * emptied by disconnecting it, so the list is never empty.
 */
export async function changeDevice(userId: string, deviceId: string, change: { name?: string; botIds?: string[] }, now: Date = new Date()): Promise<{ ok: true } | Refusal> {
  const picked = change.botIds ? [...new Set(change.botIds)] : undefined;
  if (picked && picked.length === 0) return { ok: false, status: 400, error: 'One Brick has to stay. To empty the device, disconnect it.' };
  return prisma.$transaction(async (tx) => {
    const owned = picked ? await holdOwnBricks(tx, userId, picked) : new Set<string>();
    await lockDevice(tx, deviceId);
    const device = await tx.brickDevice.findFirst({ where: { id: deviceId, ownerId: userId, revokedAt: null }, select: { id: true } });
    if (!device) return noDevice;
    if (picked) {
      if (!picked.every((id) => owned.has(id))) return { ok: false as const, status: 400, error: 'Pick from your own Bricks.' };
      await tx.brickDeviceSeat.deleteMany({ where: { deviceId, botId: { notIn: picked } } });
      const kept = new Set((await tx.brickDeviceSeat.findMany({ where: { deviceId }, select: { botId: true } })).map((seat) => seat.botId));
      for (const [place, botId] of picked.entries()) {
        if (kept.has(botId)) await tx.brickDeviceSeat.update({ where: { deviceId_botId: { deviceId, botId } }, data: { place } });
        else await tx.brickDeviceSeat.create({ data: { id: randomSecret(), deviceId, botId, place, addedAt: now } });
      }
    }
    if (change.name !== undefined) await tx.brickDevice.update({ where: { id: deviceId }, data: { name: change.name } });
    return { ok: true as const };
  });
}

/** Takes effect at once, also while the device sleeps: no token it holds is good after this. */
export async function disconnectDevice(userId: string, deviceId: string, now: Date = new Date()): Promise<{ ok: true } | Refusal> {
  const done = await prisma.$transaction(async (tx) => {
    await lockDevice(tx, deviceId);
    if ((await tx.brickDevice.count({ where: { id: deviceId, ownerId: userId, revokedAt: null } })) === 0) return false;
    await endDevice(tx, deviceId, userId, 'disconnected', now);
    return true;
  });
  if (!done) return noDevice;
  await clearLinkedNotice(userId, deviceId);
  return { ok: true };
}

/** Old challenges and counts, removed by the Bricks sweep. */
export async function tidyDeviceRows(now: Date = new Date()): Promise<void> {
  await prisma.brickDevicePairing.deleteMany({ where: { expiresAt: { lte: now } } });
  await prisma.brickDeviceChallenge.deleteMany({ where: { expiresAt: { lte: now } } });
  await prisma.brickDeviceLimit.deleteMany({ where: { windowStart: { lte: new Date(now.getTime() - LIMIT_WINDOW_MS) } } });
  // Sound never reported is counted once its hold is over, and a turn is only removed with its sound in the books
  await settleSpeech({ speechAt: { lte: new Date(now.getTime() - REPLY_HOLD_MS) } }, now);
  await prisma.brickDeviceTurn.deleteMany({ where: { createdAt: { lte: new Date(now.getTime() - TURN_KEPT_MS) }, OR: [{ speechAt: null }, { spokenSeconds: { not: null } }] } });
  await keepLastSeenToTheDay(now);
}
