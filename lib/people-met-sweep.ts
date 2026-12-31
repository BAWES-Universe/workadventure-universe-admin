import { forgetOldMet } from '@/lib/people-met';

/** How often meetings past MET_KEEP_DAYS are deleted, so they leave on time also when nobody joins a bubble. */
const EVERY_MS = 5 * 60_000;

const SLOT = Symbol.for('universe.people-met.sweep');
const slot = globalThis as unknown as Record<symbol, ReturnType<typeof setInterval> | undefined>;

/**
 * Starts the sweep timer once for this process (a second call does nothing). It never keeps the process alive and never throws, not even
 * when `run` throws at once. Another process sweeping at the same moment is safe: deleting an old row twice deletes it once.
 */
export function startPeopleMetSweep(run: () => Promise<unknown> = () => forgetOldMet(), everyMs: number = EVERY_MS): void {
  if (slot[SLOT]) return;
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void (async () => {
      try {
        await run();
      } catch (error) {
        console.error('[People met] Sweep failed:', error instanceof Error ? error.message : 'unknown');
      } finally {
        running = false;
      }
    })();
  }, everyMs);
  timer.unref?.();
  slot[SLOT] = timer;
}

/** Stops the timer (for tests). */
export function stopPeopleMetSweep(): void {
  const timer = slot[SLOT];
  if (timer) clearInterval(timer);
  slot[SLOT] = undefined;
}
