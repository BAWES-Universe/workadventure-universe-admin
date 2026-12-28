import { prisma } from '@/lib/db';

/** Why a use was turned away: the person's own monthly limit, everyone's, or a limit nobody has set. */
export type LimitStopReason = 'person' | 'month' | 'not_set';

/** From when stops are on record; null when that is not known. A migration writes it, once. */
export async function stopsRecordedFrom(): Promise<Date | null> {
  const row = await prisma.appSetting.findUnique({ where: { key: 'limitStopsSince' } });
  const at = typeof row?.value === 'string' ? new Date(row.value) : null;
  return at && !Number.isNaN(at.getTime()) ? at : null;
}

/** Whether the person's own limit is on record as turning them away since a day. A read that fails says so: nothing is written twice over it. */
export async function turnedAwaySince(product: 'apps' | 'speech' | 'replies' | 'computer', personId: string, from: Date): Promise<boolean> {
  try {
    const [row] = await prisma.$queryRaw<{ found: number }[]>`
      SELECT 1 AS found FROM "limit_stops"
      WHERE "product" = ${product} AND "reason" = 'person' AND "person_id" = ${personId} AND "day" >= ${from.toISOString().slice(0, 10)}::date LIMIT 1`;
    return !!row;
  } catch (error) {
    console.error('[LimitStop] Could not read:', error instanceof Error ? error.message : 'unknown');
    return true;
  }
}

/**
 * Keeps that a monthly limit turned a use away, so an admin can see it without reading logs or the database. Counted by day, person,
 * Brick, product, item and reason: a Brick that keeps trying adds to one row. Never a reason the answer to the Brick fails: if it
 * cannot be written, the use is still turned away and the log line below is what is left.
 */
export async function recordLimitStop(
  input: { product: 'apps' | 'speech' | 'replies' | 'computer'; item?: string | null; personId: string | null; botId: string | null; reason: LimitStopReason },
  now: Date = new Date(),
): Promise<void> {
  const item = (input.item ?? '').slice(0, 60);
  // No ids of the person or their Brick in the logs: the page has them
  console.warn(`[LimitStop] A limit turned a use away: product=${input.product} item=${item || 'none'} reason=${input.reason}`);
  try {
    // The Brick is waiting for its answer: a slow database never holds it for long over a count
    await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET LOCAL statement_timeout = '2s'`;
        await tx.$executeRaw`
          INSERT INTO "limit_stops" ("day", "person_id", "bot_id", "product", "item", "reason", "times", "last_at")
          VALUES (${now.toISOString().slice(0, 10)}::date, ${input.personId ?? ''}, ${input.botId ?? ''}, ${input.product}, ${item}, ${input.reason}, 1, ${now})
          ON CONFLICT ("day", "person_id", "bot_id", "product", "item", "reason")
          DO UPDATE SET "times" = "limit_stops"."times" + 1, "last_at" = GREATEST("limit_stops"."last_at", EXCLUDED."last_at")`;
      },
      { maxWait: 2000, timeout: 3000 },
    );
  } catch (error) {
    console.error('[LimitStop] Could not keep that a use was turned away:', error instanceof Error ? error.message : 'unknown');
  }
}
