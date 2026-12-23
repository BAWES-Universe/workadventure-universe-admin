import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { digestOf } from './crypto';
import { LIMIT_WINDOW_MS, LIMITS } from './values';

export type LimitKind = keyof typeof LIMITS;

/**
 * Counts one try against each of these and answers false when any is over. One statement per bucket, so tries that
 * arrive together are each counted. Only a digest of the account, key or address is kept.
 */
export async function withinLimits(tries: [LimitKind, string | null | undefined][], now: Date = new Date()): Promise<boolean> {
  let within = true;
  const since = new Date(now.getTime() - LIMIT_WINDOW_MS);
  for (const [kind, who] of tries) {
    if (!who) continue;
    const bucket = `${kind}:${digestOf(who).slice(0, 48)}`;
    const rows = await prisma.$queryRaw<{ count: number }[]>(Prisma.sql`
      INSERT INTO "brick_device_limits" ("bucket", "window_start", "count") VALUES (${bucket}, ${now}, 1)
      ON CONFLICT ("bucket") DO UPDATE SET
        "count" = CASE WHEN "brick_device_limits"."window_start" <= ${since} THEN 1 ELSE "brick_device_limits"."count" + 1 END,
        "window_start" = CASE WHEN "brick_device_limits"."window_start" <= ${since} THEN ${now} ELSE "brick_device_limits"."window_start" END
      RETURNING "count"`);
    if (rows[0].count > LIMITS[kind]) within = false;
  }
  return within;
}
