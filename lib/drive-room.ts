import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getServerLimits } from '@/lib/bot-limits';
import { driveLimitBytes } from '@/lib/drive-limits';
import { driveUsage } from '@/lib/drive-usage';

// A file sent without its size is measured afterwards, up to this much (the bot server's fingerprint read)
const MEASURED_UP_TO = 25 * 1024 * 1024;

/**
 * Whether a file a person sends may be kept. Null when nothing limits it: no amount was typed, or the Brick is not theirs (what
 * is sent to someone else's Brick is not in their Drive). Otherwise a check to run inside the transaction that saves the file: it
 * holds a lock of theirs, so two uploads at once cannot both take the last of the room.
 */
export async function driveRoomCheck(
  botId: string,
  userId: string,
  bytes: number | null,
  now: Date = new Date(),
): Promise<((tx: Prisma.TransactionClient) => Promise<boolean>) | null> {
  const limit = await driveLimitBytes(userId);
  if (limit === null) return null;
  const mine = await prisma.bot.findFirst({ where: { id: botId, ownerId: userId, roomId: null, deletedAt: null }, select: { id: true } });
  if (!mine) return null;
  const { files } = await getServerLimits();
  return async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`drive-room:${userId}`}, 0))`;
    const { used } = await driveUsage(userId, now, { db: tx, findable: files.findable });
    // Files taken without a size and not measured yet keep that room too, or each next one would be let in past them
    const unmeasured = await tx.botFile.count({
      where: {
        ownerId: userId,
        source: 'person',
        sizeBytes: null,
        bot: { ownerId: userId, roomId: null, deletedAt: null },
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
        ...(files.findable > 0 ? { createdAt: { gte: new Date(now.getTime() - files.findable * 24 * 60 * 60 * 1000) } } : {}),
      },
    });
    // A file of unknown size is taken only while there is room for the most it can be measured as
    return used + unmeasured * MEASURED_UP_TO + (bytes === null || bytes <= 0 ? MEASURED_UP_TO : bytes) <= limit;
  };
}
