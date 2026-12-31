import type { Prisma } from '@prisma/client';
import { getAdapter } from '@/lib/app-adapter';

// Only Google Calendar: its free/busy query answers with busy intervals and nothing else (no titles,
// places or guests). https://developers.google.com/workspace/calendar/api/v3/reference/freebusy/query
export const CALENDAR_TOOLKIT = 'googlecalendar';

/**
 * The answering Brick's own connected Google Calendar, or null. Only the connection its person already
 * gave this Brick counts: never another Brick's, a lent one or a universe's. Whether it may be used
 * right now is decided again at the moment of reading.
 */
export async function calendarGrant(db: Prisma.TransactionClient, brickId: string) {
  if (!getAdapter()) return null;
  const brick = await db.bot.findFirst({
    where: { id: brickId, roomId: null, enabled: true, deletedAt: null, goneAt: null },
    select: { ownerId: true },
  });
  if (!brick?.ownerId) return null;
  return db.botMcpServer.findFirst({
    where: {
      botId: brickId,
      enabled: true,
      connection: {
        ownerId: brick.ownerId,
        source: 'ready_made',
        providerToolkit: CALENDAR_TOOLKIT,
        providerAccountId: { not: null },
        providerConfirmedAt: { not: null },
      },
    },
    select: { id: true, connectionId: true, connection: { select: { ownerId: true } } },
  });
}

export async function hasFreeCalendar(tx: Prisma.TransactionClient, brickId: string): Promise<boolean> {
  return !!(await calendarGrant(tx, brickId));
}
