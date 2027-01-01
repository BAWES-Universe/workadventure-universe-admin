import { getAdapter } from '@/lib/app-adapter';
import type { ReadyMadeAdapter } from '@/lib/app-adapter/types';
import { checkPriceDrift } from '@/lib/instant/drift';
import { claimInstantRetry, getInstantLimits, getInstantPause, isPriceFault, resumeInstant, type InstantPause } from '@/lib/instant/state';
import { instantListedPrices, type InstantLimits } from '@/lib/instant/values';

type Waits = Pick<InstantLimits, 'pauseWindowMinutes' | 'emptyRetryMinutes' | 'longestWaitMinutes'>;

/**
 * How long this stop waits (both are Limits values). An empty provider balance has its own short wait: a try then costs nothing.
 * Over-price runs and too many failures may happen again as soon as it is back, so each such stop in a row doubles the failure
 * window, up to the longest wait (or the window, when that is longer). A price-list stop that takes over from one keeps that longer wait.
 */
export function instantWaitMinutes(pause: InstantPause, waits: Waits): number {
  if (pause.reason === 'provider_empty') return waits.emptyRetryMinutes;
  const window = waits.pauseWindowMinutes;
  if (!isPriceFault(pause.reason) && pause.reason !== 'failure_rate') return window;
  return Math.min(window * 2 ** Math.max(0, (pause.strikes ?? 1) - 1), Math.max(window, waits.longestWaitMinutes));
}

/** When a stopped Instant is next tried: after that wait, from the stop or from the last try. Never, for one nothing tries by itself. */
export function instantRetryAt(pause: InstantPause, waits: Waits): string | null {
  if (!pause.paused || pause.reason === 'manual' || pause.reason === 'unreadable') return null;
  if (pause.retryAt) return pause.retryAt;
  const at = pause.at ? Date.parse(pause.at) : NaN;
  return Number.isNaN(at) ? null : new Date(at + instantWaitMinutes(pause, waits) * 60_000).toISOString();
}

/** Every listed price can be read and none is higher than the table's. False when it cannot be told. */
async function pricesCheckOut(adapter: ReadyMadeAdapter | null): Promise<boolean> {
  if (!adapter?.instant) return false;
  const report = await checkPriceDrift(adapter, async () => undefined);
  return report.up.length === 0 && report.unreachable.length === 0 && report.gone.length < instantListedPrices().length;
}

/**
 * Whether Instant is stopped, asked by everything about to use it. Nobody holds a button for this: once the wait is over, the ask
 * itself brings it back, and if the fault is still there it stops again.
 *
 *  - too many failures: it comes back and counts only runs from now on. Each such stop in a row waits longer.
 *  - the provider's balance ran out: it comes back; a balance still empty stops it again on the next run, with nothing charged.
 *  - a price fault: the price list is read first, and it stays stopped while any price is higher than the table's or cannot be read.
 *    A tool the provider no longer lists does not hold the others back (it is not offered, and a run of it is refused with nothing
 *    charged), unless none is listed at all. A run that cost too much also waits longer each time in a row.
 */
export async function instantPauseNow(now: Date = new Date(), adapter: ReadyMadeAdapter | null = getAdapter()): Promise<InstantPause> {
  const pause = await getInstantPause();
  // `unreadable`: there is nothing to lift, and the next read says where it really stands. `manual`: a person made it, a person lifts it
  if (!pause.paused || pause.reason === 'unreadable' || pause.reason === 'manual') return pause;
  const limits = await getInstantLimits();
  const due = instantRetryAt(pause, limits);
  // A check that does not lift a stop spends nothing, so the next one is a plain wait later, not a doubled one
  const again = pause.reason === 'provider_empty' ? limits.emptyRetryMinutes : limits.pauseWindowMinutes;
  if (due && now.getTime() < Date.parse(due)) return pause;
  try {
    const claim = await claimInstantRetry(pause, now, again);
    if (!claim) return getInstantPause();
    if (isPriceFault(pause.reason)) {
      if (!(await pricesCheckOut(adapter))) return getInstantPause();
    }
    const after = await resumeInstant(null, pause, now, claim);
    if (!after.paused) console.warn(`[Instant] Back on after stopping for: ${pause.reason}`);
    return after;
  } catch (error) {
    // Stays stopped, and a later ask tries again
    console.error('[Instant] Could not try to come back:', error instanceof Error ? error.message : 'unknown');
    return pause;
  }
}

/**
 * Only a super admin's explicit request can start Instant again. Check the whole table on a price stop or a legacy manual
 * stop, since a listed price could have risen while it was stopped. A failed check leaves the original stop intact.
 */
export async function restartInstant(userId: string, pause: InstantPause, adapter: ReadyMadeAdapter | null = getAdapter()): Promise<InstantPause> {
  if (!pause.paused || pause.reason === 'unreadable') return pause;
  if (pause.reason === 'manual' || pause.reason === 'price_over_top' || pause.reason === 'price_drift') {
    if (!(await pricesCheckOut(adapter))) return pause;
  }
  return resumeInstant(userId, pause);
}
