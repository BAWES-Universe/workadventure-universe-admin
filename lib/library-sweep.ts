import { retireFiles } from '@/lib/artifact-service';
import { artifactFiles } from '@/lib/artifact-storage';
import { reportFailure } from '@/lib/report-failure';

/**
 * How often Orbit takes the files that are waiting to go out of the bucket: those of deleted team copies and Universes, those of team
 * copies whose write never landed (once their wait is over, and only when no version names them), and the old addresses of artifacts that
 * became private. Without this they would leave only when somebody next deleted something, so a Universe whose Library holds more files than
 * one pass takes, or a bucket that was down for a while, would keep them until then.
 */
const EVERY_MS = 5 * 60_000;
/** One tick takes at most this many batches (500 files each), and stops as soon as a batch is not full. */
export const librarySweepLimits = { rounds: 20 };

const SLOT = Symbol.for('universe.library.sweep');
const slot = globalThis as unknown as Record<symbol, ReturnType<typeof setInterval> | undefined>;

/** One sweep: the batches of the list that are due now. A bucket that refuses ends the sweep (the files stay listed for the next tick). */
export async function runLibrarySweep(files = artifactFiles, now: Date = new Date()): Promise<void> {
  await retireFiles({ files, now }, librarySweepLimits.rounds);
}

/**
 * Starts the sweep timer once for this process (a second call does nothing). It never keeps the process alive and never throws, not even
 * when `run` throws at once. Another process sweeping at the same moment is safe: a file removed twice is removed, and its row goes with it.
 */
export function startLibrarySweep(run: () => Promise<unknown> = () => runLibrarySweep(), everyMs: number = EVERY_MS): void {
  if (slot[SLOT]) return;
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void (async () => {
      try {
        await run();
      } catch (error) {
        console.error('[Library] Sweep failed:', error instanceof Error ? error.message : 'unknown');
        reportFailure('lib/library-sweep', '[Library] Sweep failed', error);
      } finally {
        running = false;
      }
    })();
  }, everyMs);
  timer.unref?.();
  slot[SLOT] = timer;
}

/** Stops the timer (for tests). */
export function stopLibrarySweep(): void {
  const timer = slot[SLOT];
  if (timer) clearInterval(timer);
  slot[SLOT] = undefined;
}
