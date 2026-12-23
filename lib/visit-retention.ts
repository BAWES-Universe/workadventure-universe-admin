import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';

/**
 * How long visit records (who came to which room, `room_accesses`) are kept: one setting for the whole server, typed by a super admin
 * under Admin → Visit records. Empty keeps them all, which is what Orbit always did, so nothing is deleted until a number is saved.
 */
export const KEEP_DAYS_RANGE = { min: 1, max: 3650 } as const;

const SETTING_KEY = 'visit-records';
const DAY_MS = 24 * 60 * 60_000;
/** Deleted in small steps, so one large clean-up never holds the table that every room entry writes to. */
export const visitSweepLimits = { batch: 1000, rounds: 500 };

/** A stored or sent number of days, when it is a whole number inside the range. */
export function isKeepDays(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= KEEP_DAYS_RANGE.min && (value as number) <= KEEP_DAYS_RANGE.max;
}

/** The days visit records are kept, or null to keep them all. Anything unreadable counts as "keep": it never deletes. */
export async function getKeepDays(): Promise<number | null> {
  const row = await prisma.appSetting.findUnique({ where: { key: SETTING_KEY } });
  const keepDays = (row?.value as { keepDays?: unknown } | null | undefined)?.keepDays;
  return isKeepDays(keepDays) ? keepDays : null;
}

export async function saveKeepDays(keepDays: number | null, userId: string): Promise<void> {
  const value = { keepDays } as Prisma.InputJsonValue;
  await prisma.appSetting.upsert({
    where: { key: SETTING_KEY },
    create: { key: SETTING_KEY, value, updatedById: userId },
    update: { value, updatedById: userId },
  });
}

function olderThan(keepDays: number, now: Date) {
  return { accessedAt: { lt: new Date(now.getTime() - keepDays * DAY_MS) } };
}

/** How many visit records a number of days would delete now. */
export async function countOlderThan(keepDays: number, now: Date = new Date()): Promise<number> {
  return prisma.roomAccess.count({ where: olderThan(keepDays, now) });
}

/**
 * Deletes the visit records older than the saved number of days, oldest first. The setting is read again before every step, so emptying
 * or raising it takes effect at once, even in the middle of a long clean-up.
 */
export async function sweepVisitRecords(now: Date = new Date()): Promise<number> {
  let deleted = 0;
  for (let round = 0; round < visitSweepLimits.rounds; round += 1) {
    const keepDays = await getKeepDays();
    if (keepDays === null) break;
    const rows = await prisma.roomAccess.findMany({
      where: olderThan(keepDays, now),
      orderBy: { accessedAt: 'asc' },
      take: visitSweepLimits.batch,
      select: { id: true },
    });
    if (rows.length === 0) break;
    deleted += (await prisma.roomAccess.deleteMany({ where: { id: { in: rows.map((row) => row.id) } } })).count;
    if (rows.length < visitSweepLimits.batch) break;
  }
  if (deleted > 0) console.info(`[Visits] Deleted ${deleted} old visit records.`);
  return deleted;
}

const EVERY_MS = 60 * 60_000;
const SLOT = Symbol.for('universe.visits.sweep');
const slot = globalThis as unknown as Record<symbol, ReturnType<typeof setInterval> | undefined>;

/**
 * Starts the hourly clean-up once for this process (a second call does nothing). It never keeps the process alive and never throws.
 * Another process cleaning at the same moment is safe: a row already gone is simply not counted.
 */
export function startVisitRetentionSweep(run: () => Promise<unknown> = () => sweepVisitRecords(), everyMs: number = EVERY_MS): void {
  if (slot[SLOT]) return;
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void (async () => {
      try {
        await run();
      } catch (error) {
        console.error('[Visits] Clean-up failed:', error instanceof Error ? error.message : 'unknown');
      } finally {
        running = false;
      }
    })();
  }, everyMs);
  timer.unref?.();
  slot[SLOT] = timer;
}

/** Stops the timer (for tests). */
export function stopVisitRetentionSweep(): void {
  const timer = slot[SLOT];
  if (timer) clearInterval(timer);
  slot[SLOT] = undefined;
}
