import { sweepForgetNotes } from '@/lib/bot-privacy';
import { reportFailure } from '@/lib/report-failure';

/**
 * How often Orbit drops the notes of Forgets a bot server reported (botMemoryForgetDone) once their time is over
 * (FORGET_NOTE_KEPT_MS). A note is only there to stop a save made from before the Forget, and holds the id the person is saved
 * under, so it does not wait for the next report.
 */
const EVERY_MS = 10 * 60_000;

const SLOT = Symbol.for('universe.forget-notes.sweep');
const slot = globalThis as unknown as Record<symbol, ReturnType<typeof setInterval> | undefined>;

/**
 * Starts the sweep timer once for this process (a second call does nothing). It never keeps the process alive and never throws,
 * not even when `run` throws at once. Another process sweeping at the same moment is safe: the same old rows are dropped.
 */
export function startForgetNotesSweep(run: () => Promise<unknown> = () => sweepForgetNotes(), everyMs: number = EVERY_MS): void {
  if (slot[SLOT]) return;
  const timer = setInterval(() => {
    void (async () => {
      try {
        await run();
      } catch (error) {
        console.error('[Forget notes] Sweep failed:', error instanceof Error ? error.message : 'unknown');
        reportFailure('lib/forget-notes-sweep', '[Forget notes] Sweep failed', error);
      }
    })();
  }, everyMs);
  timer.unref?.();
  slot[SLOT] = timer;
}

/** Stops the timer (for tests). */
export function stopForgetNotesSweep(): void {
  const timer = slot[SLOT];
  if (timer) clearInterval(timer);
  slot[SLOT] = undefined;
}
