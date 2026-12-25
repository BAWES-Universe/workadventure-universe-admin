import { getAdapter } from '@/lib/app-adapter';
import type { ReadyMadeAdapter } from '@/lib/app-adapter/types';
import { checkPriceDrift } from '@/lib/instant/drift';
import { claimInstantRetry, getInstantLimits, getInstantPause, handStopToPriceFault, isPriceFault, resumeInstant, type InstantPause } from '@/lib/instant/state';
import { instantListedPrices } from '@/lib/instant/values';

const DAY_MINUTES = 24 * 60;

/**
 * How long this stop waits: the failure window (a Limits value). Over-price runs and too many failures may happen again as soon as
 * it is back, so each such stop in a row doubles the wait, up to a day (or the window, when that is longer). A price-list stop that
 * takes over from one keeps that longer wait. An empty provider balance always waits one window: a run then costs nothing.
 */
export function instantWaitMinutes(pause: InstantPause, windowMinutes: number): number {
  if (!isPriceFault(pause.reason) && pause.reason !== 'failure_rate') return windowMinutes;
  return Math.min(windowMinutes * 2 ** Math.max(0, (pause.strikes ?? 1) - 1), Math.max(windowMinutes, DAY_MINUTES));
}

/** When a stopped Instant is next tried: after that wait, from the stop or from the last try. */
export function instantRetryAt(pause: InstantPause, waitMinutes: number): string | null {
  if (!pause.paused) return null;
  if (pause.retryAt) return pause.retryAt;
  const at = pause.at ? Date.parse(pause.at) : NaN;
  return Number.isNaN(at) ? null : new Date(at + instantWaitMinutes(pause, waitMinutes) * 60_000).toISOString();
}

/** Every listed price can be read and none is higher than the table's. False when it cannot be told. */
async function pricesCheckOut(adapter: ReadyMadeAdapter | null): Promise<boolean> {
  if (!adapter?.instant) return false;
  const report = await checkPriceDrift(adapter, async () => undefined);
  return report.up.length === 0 && report.unreachable.length === 0 && report.gone.length < instantListedPrices().length;
}

/**
 * Start a stop made by hand: a super admin's own act, and only of the stop they looked at. The prices are read first; if one does
 * not check out, it stays stopped as a price stop.
 */
export async function startHeldInstant(userId: string, adapter: ReadyMadeAdapter | null = getAdapter()): Promise<InstantPause> {
  const pause = await getInstantPause();
  if (!pause.paused || pause.reason !== 'manual') return pause;
  return (await pricesCheckOut(adapter)) ? resumeInstant(userId, pause) : handStopToPriceFault(userId, pause);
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
/** `asked`: a super admin said to try now, so the wait is not sat out. The check a price fault needs is made all the same. */
export async function instantPauseNow(now: Date = new Date(), adapter: ReadyMadeAdapter | null = getAdapter(), asked = false): Promise<InstantPause> {
  const pause = await getInstantPause();
  // `unreadable`: there is nothing to lift, and the next read says where it really stands. `manual`: a person made it, a person lifts it
  if (!pause.paused || pause.reason === 'unreadable' || pause.reason === 'manual') return pause;
  const window = (await getInstantLimits()).pauseWindowMinutes;
  const due = instantRetryAt(pause, window);
  if (!asked && due && now.getTime() < Date.parse(due)) return pause;
  try {
    // The longer wait is from the stop; a check that does not lift it spends nothing, so the next one is a plain window later
    if (!(await claimInstantRetry(pause, now, window))) return getInstantPause();
    if (isPriceFault(pause.reason)) {
      if (!(await pricesCheckOut(adapter))) return getInstantPause();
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
