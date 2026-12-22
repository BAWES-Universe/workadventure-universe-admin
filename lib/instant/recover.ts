import { getAdapter } from '@/lib/app-adapter';
import type { ReadyMadeAdapter } from '@/lib/app-adapter/types';
import { checkPriceDrift } from '@/lib/instant/drift';
import { claimInstantRetry, getInstantLimits, getInstantPause, isPriceFault, resumeInstant, type InstantPause } from '@/lib/instant/state';

/** When a stopped Instant is next tried: after the failure window (a Limits value), from the stop or from the last try. */
export function instantRetryAt(pause: InstantPause, waitMinutes: number): string | null {
  if (!pause.paused) return null;
  if (pause.retryAt) return pause.retryAt;
  const at = pause.at ? Date.parse(pause.at) : NaN;
  return Number.isNaN(at) ? null : new Date(at + waitMinutes * 60_000).toISOString();
}

/**
 * Whether Instant is stopped, asked by everything about to use it. Nobody holds a button for this: once the wait is over, the ask
 * itself brings it back, and if the fault is still there it stops again.
 *
 *  - too many failures: it comes back and counts only runs from now on.
 *  - the provider's balance ran out: it comes back; a balance still empty stops it again on the next run, with nothing charged.
 *  - a price fault: the price list is read first, and it stays stopped while any price is higher than the table's or cannot be read.
 */
export async function instantPauseNow(now: Date = new Date(), adapter: ReadyMadeAdapter | null = getAdapter()): Promise<InstantPause> {
  const pause = await getInstantPause();
  // `unreadable`: there is nothing to lift, and the next read says where it really stands
  if (!pause.paused || pause.reason === 'unreadable') return pause;
  const wait = (await getInstantLimits()).pauseWindowMinutes;
  const due = instantRetryAt(pause, wait);
  if (due && now.getTime() < Date.parse(due)) return pause;
  try {
    if (!(await claimInstantRetry(pause, now, wait))) return getInstantPause();
    if (isPriceFault(pause.reason)) {
      if (!adapter?.instant) return getInstantPause();
      const report = await checkPriceDrift(adapter, async () => undefined);
      if (report.up.length > 0 || report.unreachable.length > 0) return getInstantPause();
    }
    const after = await resumeInstant(null, pause, now);
    if (!after.paused) console.warn(`[Instant] Back on after stopping for: ${pause.reason}`);
    return after;
  } catch (error) {
    // Stays stopped, and a later ask tries again
    console.error('[Instant] Could not try to come back:', error instanceof Error ? error.message : 'unknown');
    return pause;
  }
}
