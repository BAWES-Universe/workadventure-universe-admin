import { getAdapter } from '@/lib/app-adapter';
import type { ReadyMadeAdapter } from '@/lib/app-adapter/types';
import { checkPriceDrift } from '@/lib/instant/drift';
import { resumeInstant, type InstantPause } from '@/lib/instant/state';
import { instantListedPrices } from '@/lib/instant/values';

/** Every listed price can be read and none is higher than the table's. False when it cannot be told. */
async function pricesCheckOut(adapter: ReadyMadeAdapter | null): Promise<boolean> {
  if (!adapter?.instant) return false;
  const report = await checkPriceDrift(adapter, async () => undefined);
  return report.up.length === 0 && report.unreachable.length === 0 && report.gone.length < instantListedPrices().length;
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
