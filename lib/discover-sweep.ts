import { reconcileMissing } from '@/lib/discover';

/**
 * How often Orbit finishes what a hold, a release or an older Orbit running beside it left half done (reconcileMissing: a copy still held after
 * its original was released, a version that was unpublished by something that skipped the step, a listing nobody made). A listing that waits
 * for this is never shown meanwhile (the lists check every hold and every rule themselves), so the wait costs nothing but time.
 */
const EVERY_MS = 60_000;
/** One tick looks at this many items at a time and goes on while it finds that many, but never for more than this many rounds. */
const BATCH = 100;
const MAX_ROUNDS = 20;

const SLOT = Symbol.for('universe.discover.sweep');
const slot = globalThis as unknown as Record<symbol, ReturnType<typeof setInterval> | undefined>;

/** One sweep: rounds of reconcileMissing until a round finds less than a full batch. Returns how many items it brought in line. */
export async function runDiscoverSweep(): Promise<number> {
  let total = 0;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const found = await reconcileMissing(BATCH);
    total += found;
    if (found < BATCH) break;
  }
  return total;
}

/**
 * Starts the sweep timer once for this process (a second call does nothing). It never keeps the process alive and never throws. Another
 * process sweeping at the same moment is safe: every item is brought in line under its own lock, and doing it twice changes nothing.
 */
export function startDiscoverSweep(run: () => Promise<unknown> = runDiscoverSweep, everyMs: number = EVERY_MS): void {
  if (slot[SLOT]) return;
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    run()
      .catch((error) => console.error('[Discover] Sweep failed:', error instanceof Error ? error.message : 'unknown'))
      .finally(() => {
        running = false;
      });
  }, everyMs);
  timer.unref?.();
  slot[SLOT] = timer;
}

/** Stops the timer (for tests). */
export function stopDiscoverSweep(): void {
  const timer = slot[SLOT];
  if (timer) clearInterval(timer);
  slot[SLOT] = undefined;
}
