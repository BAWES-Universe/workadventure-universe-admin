import { prisma } from '@/lib/db';
import { dayOf } from '@/lib/page-ai';

/**
 * A page's AI tries (who, by account id or keyed hash, and on which day) only count that day's limits, so they are deleted once the day
 * has passed. A timer does it, so nothing stays because nobody happened to use a page.
 */
const EVERY_MS = 60 * 60_000;

const SLOT = Symbol.for('universe.page-ai.sweep');
const slot = globalThis as unknown as Record<symbol, ReturnType<typeof setInterval> | undefined>;

export async function runPageAiSweep(now: Date = new Date()): Promise<void> {
  await prisma.pageAiUse.deleteMany({ where: { day: { lt: dayOf(now) } } });
}

/** Starts the timer once for this process, with a first pass at once. It never keeps the process alive and never throws. */
export function startPageAiSweep(run: () => Promise<unknown> = () => runPageAiSweep(), everyMs: number = EVERY_MS): void {
  if (slot[SLOT]) return;
  const sweep = () =>
    void (async () => {
      try {
        await run();
      } catch (error) {
        console.error('[PageAi] Sweep failed:', error instanceof Error ? error.message : 'unknown');
      }
    })();
  sweep();
  const timer = setInterval(sweep, everyMs);
  timer.unref?.();
  slot[SLOT] = timer;
}

/** Stops the timer (for tests). */
export function stopPageAiSweep(): void {
  const timer = slot[SLOT];
  if (timer) clearInterval(timer);
  slot[SLOT] = undefined;
}
