import { prisma } from '@/lib/db';

/** Who has met a stop, so the Status page can say how many people it reaches. */

export type StopKey = 'instant' | 'instant-price' | 'code-jobs' | 'computer-route' | 'apps' | 'computers';

/** Keeps that this person met the stop just now. Never a reason their request fails or waits. */
export async function noteStopped(key: StopKey, personId: string, now: Date = new Date()): Promise<void> {
  try {
    // At most one write a minute for a person, however often their Brick asks
    await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET LOCAL statement_timeout = '2s'`;
        await tx.$executeRaw`
          INSERT INTO "stop_seen" ("stop_key", "person_id", "last_at") VALUES (${key}, ${personId}, ${now})
          ON CONFLICT ("stop_key", "person_id") DO UPDATE SET "last_at" = EXCLUDED."last_at"
          WHERE "stop_seen"."last_at" < ${new Date(now.getTime() - 60_000)}`;
      },
      { maxWait: 2000, timeout: 3000 },
    );
  } catch (error) {
    console.error('[Stops] Could not keep who met a stop:', error instanceof Error ? error.message : 'unknown');
  }
}

/** How many different people met it since it began. None is claimed for a stop with no start time: the count would take in old stops. */
export async function peopleStopped(key: StopKey, since: string | null): Promise<number> {
  const at = since ? new Date(since) : null;
  if (!at || Number.isNaN(at.getTime())) return 0;
  return prisma.stopSeen.count({ where: { stopKey: key, lastAt: { gte: at } } });
}
