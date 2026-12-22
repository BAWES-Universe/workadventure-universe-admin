import { reconcileMissingBatch, type SweepCursor } from '@/lib/discover';
import { reportFailure } from '@/lib/report-failure';

/**
 * How often Orbit finishes what a hold, a release or an older Orbit running beside it left half done (reconcileMissing: a copy still held after
 * its original was released, a version that was unpublished by something that skipped the step, a listing nobody made). A listing that waits
 * for this is never shown meanwhile (the lists check every hold and every rule themselves), so the wait costs nothing but time.
 */
export const DISCOVER_SWEEP_MS = 60_000;
/** One tick looks at `batch` items at a time and goes on while it finds that many, but never for more than `rounds` rounds (a test seam). */
export const sweepLimits = { batch: 100, rounds: 20 };

const SLOT = Symbol.for('universe.discover.sweep');
const slot = globalThis as unknown as Record<symbol, ReturnType<typeof setInterval> | undefined>;

/**
 * One sweep: rounds of reconcileMissingBatch, each starting where the last one ended (an item that fails every time is passed over, not asked
 * again in every round), for as long as a round is full (it looked at a whole batch, whatever it brought in line), never for more than `sweepLimits.rounds`.
 * Returns how many items it brought in line. Rows of released holds are never removed: one that is old can still be what keeps an out-of-date
 * approval hidden when its repair keeps failing, and the rows are tiny.
 */
export async function runDiscoverSweep(): Promise<number> {
  let total = 0;
  let after: SweepCursor | null = null;
  for (let round = 0; round < sweepLimits.rounds; round++) {
    const batch: Awaited<ReturnType<typeof reconcileMissingBatch>> = await reconcileMissingBatch(sweepLimits.batch, new Date(), after);
    total += batch.handled;
    after = batch.last;
    if (batch.selected < sweepLimits.batch || !after) break;
  }
  return total;
}

/**
 * Starts the sweep timer once for this process (a second call does nothing). It never keeps the process alive and never throws, not even when
 * `run` throws at once instead of returning a promise. Another process sweeping at the same moment is safe: every item is brought in line under
 * its own lock, and doing it twice changes nothing.
 */
export function startDiscoverSweep(run: () => Promise<unknown> = runDiscoverSweep, everyMs: number = DISCOVER_SWEEP_MS): void {
  if (slot[SLOT]) return;
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void (async () => {
      try {
        await run();
      } catch (error) {
        console.error('[Discover] Sweep failed:', error instanceof Error ? error.message : 'unknown');
        reportFailure('lib/discover-sweep', '[Discover] Sweep failed', error);
      } finally {
        running = false;
      }
    })();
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
