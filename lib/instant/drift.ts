import { getAdapter } from '@/lib/app-adapter';
import type { ReadyMadeAdapter } from '@/lib/app-adapter/types';
import { toolSchemas } from '@/lib/instant/schema-cache';
import { pauseInstant } from '@/lib/instant/state';
import { instantListedPrices, usdToMicros } from '@/lib/instant/values';

/** The trusted prices against Composio's own listing: a price that moved up stops Instant, and it stays stopped while one is up. */

export interface DriftReport {
  checkedAt: string;
  /** The live price words differ from the words the table was read against, and the live figure is higher: Instant was paused. */
  up: string[];
  /** The words differ, but the figure does not read higher (or cannot be read): for a person to look at. */
  changed: string[];
  /** Composio no longer lists the tool or no longer serves it as Instant: runs of it will be refused by Composio. */
  gone: string[];
  /** Composio could not be asked about these this time. */
  unreachable: string[];
}

/** The first dollar figure in Composio's price words, in micros (exact), or null. "$0.007 per search" is 7,000. */
function firstDollars(words: string): number | null {
  const match = /\$(\d+(?:\.\d+)?)/.exec(words);
  return match ? usdToMicros(match[1]) : null;
}

export async function checkPriceDrift(adapter: ReadyMadeAdapter | null = getAdapter(), pause: (reason: string) => Promise<unknown> = pauseInstant, only?: string): Promise<DriftReport> {
  const report: DriftReport = { checkedAt: new Date().toISOString(), up: [], changed: [], gone: [], unreachable: [] };
  const instant = adapter?.instant;
  if (!instant) return report;
  for (const row of instantListedPrices().filter((one) => !only || one.tool === only)) {
    try {
      const live = await instant.tool(row.tool);
      if (!live || !live.instantSupported) {
        report.gone.push(row.tool);
        toolSchemas.delete(row.tool);
        continue;
      }
      if (live.priceWords === row.listed) continue;
      // Words we cannot read a figure from count as higher: a price we cannot read is not a price we can hold a run to
      const figure = live.priceWords ? firstDollars(live.priceWords) : null;
      if (figure === null || figure > row.unitMicros) report.up.push(row.tool);
      else report.changed.push(row.tool);
    } catch (error) {
      report.unreachable.push(row.tool);
      console.error('[Instant] Could not read a tool price:', error instanceof Error ? error.message : 'unknown');
    }
  }
  if (report.up.length > 0) await pause('price_drift');
  return report;
}
