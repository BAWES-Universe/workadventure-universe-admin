import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';

/**
 * Uses of a lent app, or of a universe's own app, by a bot of that universe (game #2001 step 7). One row for each call id of each bot (two bots
 * may use the same id, and neither hides the other's use), so a retried call counts once. These are what "today 12 of 200" and "this month's uses" read. A person's own app used by their own
 * Brick is not written here: that is the meter's alone.
 */

/** The universe a room bot stands in, or null (a Brick, a bot that is gone). */
export async function botUniverseId(botId: string): Promise<string | null> {
  const bot = await prisma.bot.findUnique({ where: { id: botId }, select: { room: { select: { world: { select: { universeId: true } } } } } });
  return bot?.room?.world.universeId ?? null;
}

/** A day starts at 00:00 UTC, the same for everyone, so "uses a day" means one thing everywhere. */
export function startOfDay(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

export function startOfMonth(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

export const usesToday = (connectionId: string, universeId: string, now: Date = new Date()) =>
  prisma.appUse.count({ where: { connectionId, universeId, usedAt: { gte: startOfDay(now) } } });

export type UseOutcome = 'recorded' | 'again' | 'limit_reached' | 'gone' | 'off';

/**
 * Writes one use under its call id. With a limit, the day's count and this write happen together under one lock, so two calls at
 * once can never both take the last use. The same call id again is `again` and adds nothing, even at the limit: a retry is the
 * same use. Never throws on a duplicate. For a new tool call the caller can reserve its meter line inside this transaction.
 * A refused reservation throws to undo the daily count too.
 *
 * What allowed the use is read again under lock before it is written (`serverId` is the bot's grant; `lend` is the lend of a
 * person's app): taking an app back holds the same rows for update, so a check that was waiting while the app was taken back finds
 * it gone (`gone`) and records nothing, never a use after the take-back. A grant switched off meanwhile is `off`, the same.
 */
export async function recordUse(
  input: { connectionId: string; universeId: string; botId: string; callId: string; limit: number | null; serverId?: string; lend?: boolean },
  reserve?: (tx: Prisma.TransactionClient) => Promise<void>,
): Promise<UseOutcome> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`app-use:${input.connectionId}:${input.universeId}`}))`;
    // The app's own row first, the same first lock as taking an app back or letting a bot use it: disconnecting deletes this row
    // before the rows that hang on it, so it waits here (holding nothing a check needs) or finds the app gone, and never waits
    // on a lend or a grant that a check holds while the check waits on the other
    const held = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "app_connections" WHERE "id" = ${input.connectionId} FOR SHARE`;
    if (held.length === 0) return 'gone';
    if (input.lend) {
      const lend = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "app_lends" WHERE "connection_id" = ${input.connectionId} AND "universe_id" = ${input.universeId} FOR SHARE`;
      if (lend.length === 0) return 'gone';
    }
    if (input.serverId) {
      const grant = await tx.$queryRaw<{ id: string; enabled: boolean }[]>`SELECT "id", "enabled" FROM "bot_mcp_servers" WHERE "id" = ${input.serverId} AND "bot_id" = ${input.botId} AND "connection_id" = ${input.connectionId} FOR SHARE`;
      if (grant.length === 0) return 'gone';
      // Switched off while the check was waiting: nothing is recorded, and nothing is let through
      if (!grant[0].enabled) return 'off';
    }
    const seen = await tx.appUse.findUnique({ where: { connectionId_botId_callId: { connectionId: input.connectionId, botId: input.botId, callId: input.callId } }, select: { id: true } });
    if (seen) return 'again';
    // One moment for the day's count and the write: a transaction that began before midnight and got the lock after it cannot
    // count the new day and then file the use under the old one
    const now = new Date();
    if (input.limit !== null) {
      const today = await tx.appUse.count({ where: { connectionId: input.connectionId, universeId: input.universeId, usedAt: { gte: startOfDay(now) } } });
      if (today >= input.limit) return 'limit_reached';
    }
    await tx.appUse.create({ data: { connectionId: input.connectionId, universeId: input.universeId, botId: input.botId, callId: input.callId, usedAt: now } });
    await reserve?.(tx);
    return 'recorded';
  });
}
