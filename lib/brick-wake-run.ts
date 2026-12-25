import type { Prisma } from '@prisma/client';

/**
 * The scheduler's part of a watch on an App (approved item 44): what a run of it is told it was woken by, and the owner's
 * most a day. Kept apart from lib/brick-wake so the scheduler and the wake screens never import each other in a circle.
 */

const DAY = 24 * 60 * 60 * 1000;

/** What a run is told about its wake. Never anything the App sent: the Brick reads the App itself, as it may. */
export interface RunWake {
  app: string;
  eventName: string | null;
  /** Orbit's own address of the App's picture, when it has one. */
  logo?: string | null;
  /** When what woke it arrived; null when nothing is known to have arrived, also for a catch-up look. */
  arrivedAt: string | null;
  /** A catch-up look (nothing is known to have arrived): owed since when, so one that fails is owed again. */
  catchUpAt?: string;
  /** The App could not tell us between these two times, and this run is the look after. */
  away: { from: string; to: string } | null;
  /** This is the last wake of the day's most: when it can be woken again, and the most. */
  restsUntil: string | null;
  maxPerDay: number | null;
}

/**
 * Called under the item's row lock, before a run is made. `hold` when the day's most is used up (the wake rests until the
 * oldest of them is a day old, and the item keeps nothing due). `wake` is what to keep on the run; null for any other item.
 * A run the owner asked for (Run now) is extra: it neither counts nor waits.
 */
export async function takeWake(tx: Prisma.TransactionClient, itemId: string, now: Date, manual: boolean): Promise<{ hold: boolean; wake: RunWake | null }> {
  const wake = await tx.brickWake.findUnique({ where: { itemId } });
  if (!wake) return { hold: false, wake: null };
  const rest: Prisma.BrickWakeUpdateInput = {};
  let restsUntil: Date | null = null;
  if (!manual && wake.event && wake.maxPerDay !== null) {
    const counted = await tx.brickItemRun.findMany({
      where: { itemId, manual: false, itemReminder: false, claimedAt: { gt: new Date(now.getTime() - DAY) }, NOT: { state: 'dropped', attempts: 0 } },
      orderBy: { claimedAt: 'asc' },
      select: { claimedAt: true },
    });
    if (counted.length >= wake.maxPerDay) {
      // What was waiting to be looked at is still owed: it is looked at once after the rest
      const restingUntil = new Date(counted[counted.length - wake.maxPerDay].claimedAt.getTime() + DAY);
      await tx.brickWake.update({ where: { itemId }, data: { restingUntil, arrivedAt: wake.arrivedAt ?? now, catchUp: wake.arrivedAt ? wake.catchUp : true } });
      return { hold: true, wake: null };
    }
    if (counted.length + 1 >= wake.maxPerDay) {
      restsUntil = new Date((counted[0]?.claimedAt ?? now).getTime() + DAY);
      rest.restingUntil = restsUntil;
    }
  }
  const away = wake.awaySince && wake.awayUntil ? { from: wake.awaySince.toISOString(), to: wake.awayUntil.toISOString() } : null;
  await tx.brickWake.update({ where: { itemId }, data: { ...rest, arrivedAt: null, catchUp: false, ...(away ? { awaySince: null, awayUntil: null } : {}) } });
  const owedSince = wake.arrivedAt?.toISOString() ?? null;
  return {
    hold: false,
    wake: {
      app: wake.appName,
      eventName: wake.eventName,
      logo: wake.logo,
      arrivedAt: wake.catchUp ? null : owedSince,
      ...(wake.catchUp && owedSince ? { catchUpAt: owedSince } : {}),
      away,
      restsUntil: restsUntil?.toISOString() ?? null,
      maxPerDay: wake.maxPerDay,
    },
  };
}

/**
 * A woken run that did not get to look (it failed, or was dropped unreported): what it was to look at is still owed, so it is
 * put back. With `retryAt` the watch is due again then; the most a day still holds it (takeWake).
 */
export async function owedAgain(tx: Prisma.TransactionClient, itemId: string, runWake: unknown, retryAt: Date | null): Promise<void> {
  const run = runWake as RunWake | null | undefined;
  const owed = run?.arrivedAt ?? run?.catchUpAt ?? run?.away?.to;
  if (!run || !owed) return;
  const wake = await tx.brickWake.findUnique({ where: { itemId } });
  if (!wake?.event) return;
  // Something that arrived while the run was out stays an arrival
  const arrived = run.arrivedAt ?? (wake.arrivedAt && !wake.catchUp ? wake.arrivedAt.toISOString() : null);
  await tx.brickWake.update({
    where: { itemId },
    data: { arrivedAt: new Date(arrived ?? owed), catchUp: arrived === null, ...(run.away && !wake.awaySince ? { awaySince: new Date(run.away.from), awayUntil: new Date(run.away.to) } : {}) },
  });
  if (retryAt) await tx.brickItem.updateMany({ where: { id: itemId, state: 'on' }, data: { nextDueAt: retryAt } });
}
